// smlib-wasm facade: the single ownership boundary between JS and SMLib.
//
// Everything in this header exists to make one class of bug impossible rather
// than merely unlikely. The shipped smlib wasm hands JS raw `SmBrep*`/`SmFace*`
// addresses, so faijs has to simulate a GC in TypeScript over a module-level
// Set keyed by those addresses; every new op adds another ownership obligation
// and a missed one is a wasm trap (plan §3 B1-B7). Here JS only ever sees a
// `smw::Id`, which is an index into a C++ table that never reuses values.
//
// Invariants (each has a unit test, plan §5.2):
//   I1  No pointer ever crosses the boundary. All references are `Id`.
//   I2  Every entry point resolves through `resolve(id, expectedKind)`:
//       missing -> ErrBadId, wrong kind -> ErrWrongKind. A `SmFace*` can never
//       be dereferenced as an `SmBrep*` (the shell-defect class of bug).
//   I3  Sub-shape slots carry the owner's topology generation; using one after
//       the owner's topology changed is ErrStaleSubshape, not use-after-free.
//   I4  Any op that rewrites an owner's topology bumps its generation and
//       invalidates the sub-shape slots registered under it.
//   I5  Ids are monotonic and never reused, so a released id cannot alias a
//       freshly allocated object (no ABA).
#ifndef SMLIB_WASM_FACADE_SMLIB_KERNEL_H
#define SMLIB_WASM_FACADE_SMLIB_KERNEL_H

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

namespace smw {

using Id = uint32_t;
constexpr Id kInvalidId = 0;

// The C++-side type truth. JS cannot lie about this: it is stored per slot and
// checked on every resolve.
enum class Kind : uint8_t {
  Solid = 1,
  Face = 2,
  Edge = 3,
  Mesh = 4,
  Curve = 5,     // owned (creator result) or borrowed (SmEdge::GetCurve, owner = brep id)
  Surface = 6,   // owned (SmApiCreateSurfaceFromOrderedPoints result)
  Projection = 8, // owned 2D hidden-line projection (projection.cpp); 7 left unused
};

// Pure value 2D projection curve stored in a Projection slot. No SMLib
// pointers survive here, so the data outlives SmHCR.
struct ProjCurve {
  uint32_t kind = 0;  // 0 line 1 circle 2 ellipse 3 bezier 4 bspline 5 hyperbola 6 parabola 7 offset
  double d[8] = {0, 0, 0, 0, 0, 0, 0, 0};
  uint32_t degree = 0;
  uint32_t rational = 0;
  uint32_t periodic = 0;
  uint32_t nPoles = 0;
  uint32_t nKnots = 0;
  double first = 0.0;
  double last = 0.0;
  std::vector<double> poles2;
  std::vector<double> weights;
  std::vector<double> knots;
  std::vector<uint32_t> mults;
};

struct ProjectionData {
  std::vector<ProjCurve> visible;
  std::vector<ProjCurve> hidden;
};

void disposeProjection(ProjectionData* d);

// Plan §5.5 mesh slot payload. Two variants share one slot kind; counts[3]
// says which. All buffers are malloc'ed and freed by disposeMesh (brep_lifecycle
// dispatches Kind::Mesh there), so kernel.cpp never sees SMLib headers.
//   variant 0 (tessellate): positions f32[3V], normals f32[3V], indices u32[3T],
//     groups u32[3F] = {triStart, triCount, faceIndex} per polygon face, where
//     faceIndex is the face's position in the source brep's GetFaces order
//     (0xFFFFFFFF when the poly face has no original brep face). I1 holds: the
//     old SmFace* third element is an index now.
//   variant 1 (wireframe): wfPoints f64[3P], wfCounts u32[E] (points per edge),
//     wfEdges u32[E] = Edge slot ids (I1: never SmEdge*).
struct MeshData {
  float* positions = nullptr;
  float* normals = nullptr;
  uint32_t* indices = nullptr;
  uint32_t* groups = nullptr;
  double* wfPoints = nullptr;
  uint32_t* wfCounts = nullptr;
  uint32_t* wfEdges = nullptr;
  uint32_t counts[5] = {0, 0, 0, 0, 0};
};

// Defined in mesh.cpp; declared here so brep_lifecycle.cpp can dispatch
// Kind::Mesh without dragging SMLib headers into kernel.cpp.
void disposeMesh(MeshData* m);

// Returned by every `extern "C"` entry point. Negative-looking SM_API codes are
// never propagated directly; `smw_last_sm_status()` carries them for diagnosis.
enum Status : int32_t {
  Ok = 0,
  ErrNotInitialized = 1,
  ErrBadId = 2,          // id is not (or no longer) in the arena
  ErrWrongKind = 3,      // id is live but is not the kind this call wants
  ErrStaleSubshape = 4,  // owner's topology changed since the slot was captured
  ErrOom = 5,            // bad_alloc / malloc failure, deliberately NOT a trap
  ErrInternal = 6,       // C++ exception caught at the boundary
  ErrUseAfterRelease = 7,// debug builds only: graveyard hit
  ErrKernel = 8,         // SM_API returned != SM_SUCCESS
  ErrNullOut = 9,        // caller passed a null out-pointer
  ErrBadArg = 10,
};

struct Slot {
  Kind kind = Kind::Solid;
  void* ptr = nullptr;     // SmBrep* / SmFace* / SmEdge* / MeshData*; never leaves C++
  Id owner = 0;            // owning solid for sub-shapes; 0 when self-owned
  uint32_t topoGen = 0;    // owner's generation at capture time (I3)
  uint32_t index = 0;      // index within the owner, for diagnostics/identity
  bool alive = true;
};

// Owned by the arena: how to destroy a slot's payload. Defined in
// brep_lifecycle.cpp so this file stays free of SMLib headers.
void disposePtr(Kind kind, void* ptr);

class Kernel {
 public:
  static Kernel& instance();

  // Must be called before any other entry point. Idempotent.
  Status init();
  bool initialized() const { return initialized_; }

  // Register an object the arena now owns (I1, I5).
  Id store(Kind kind, void* ptr, Id owner = 0, uint32_t index = 0,
           uint32_t topoGen = 0);

  // Plan §5.4 find-or-create for borrowed sub-shapes: returns the id of an
  // existing live slot matching (kind, owner, ptr, index, topoGen), or stores
  // a fresh one. Repeated get_faces/get_edges/face_loops captures of the same
  // entity therefore reuse the same id instead of growing the table.
  Id findOrCreate(Kind kind, void* ptr, Id owner, uint32_t index,
                  uint32_t topoGen);

  // I2 + I3 in one place. Returns Ok and sets `outPtr` only when the id is
  // live, of the expected kind, and (for sub-shapes) not stale.
  Status resolve(Id id, Kind expected, void*& outPtr) const;
  const Slot* find(Id id) const;

  bool release(Id id);
  void releaseAll();

  // Remove a slot WITHOUT destroying its payload and return the pointer. Used
  // when ownership has already moved elsewhere, which is exactly the SM_API
  // boolean contract: pBrep1 is modified in place and returned as the result,
  // and pBrep2 is deleted by the kernel on success. Releasing either of those
  // slots afterwards would be a double free.
  void* detach(Id id);

  // Mark a slot dead WITHOUT destroying its payload and without handing the
  // pointer back. Used when ownership of the payload silently moved into a
  // kernel object: SmApiCreatePlanarFaces attaches the caller's owned curves
  // to the result brep's edges on success, so the Curve slots must stop being
  // releasable (disposing them later would be a double free), while failure
  // leaves the curves caller-owned and the slots untouched.
  bool tombstone(Id id);

  // Generational release, mirroring occt-wasm's checkpoint/releaseSince.
  Id checkpoint() const { return nextId_; }
  uint32_t releaseSince(Id mark);

  // Release every live owned slot whose id is not in `keepIds`. Borrowed
  // sub-shape registrations are governed by their owners: they survive while
  // the owner survives (id stability for face hashes) and die with it.
  // Dead registrations left behind by owner release are swept while the
  // graveyard is off, which is what keeps the arena bounded when a host
  // calls this once per statement. Returns how many live slots were released.
  uint32_t releaseExcept(const Id* keepIds, uint32_t nKeep);

  // I4: call after any op that rewrites this owner's topology.
  void bumpTopology(Id owner);

  uint32_t liveCount(Kind kind) const;
  uint32_t liveTotal() const;
  uint32_t slotCount() const { return static_cast<uint32_t>(slots_.size()); }

  // Debug-build graveyard: ids that were released, kept so that reuse of a dead
  // id reports ErrUseAfterRelease instead of ErrBadId.
  void setGraveyard(bool on) { graveyardEnabled_ = on; }
  bool graveyardEnabled() const { return graveyardEnabled_; }
  bool graveyardContains(Id id) const;

  // Leak triage (plan §5.6): one line per live slot,
  // "id=%u kind=%s owner=%u index=%u gen=%u". Consumed by smw_dump_leaks.
  std::string dumpLive() const;

  // Error channel. `fail()` records and returns, so callers can `return fail()`.
  Status fail(Status st, const std::string& msg, long smStatus = 0);
  Status lastStatus() const { return lastStatus_; }
  long lastSmStatus() const { return lastSmStatus_; }
  const std::string& lastMessage() const { return lastMessage_; }
  void clearError();

 private:
  Kernel() = default;
  Kernel(const Kernel&) = delete;
  Kernel& operator=(const Kernel&) = delete;

  std::unordered_map<Id, Slot> slots_;
  std::unordered_map<Id, Slot> graveyard_;
  Id nextId_ = 1;  // 0 is reserved as invalid; ids are never reused (I5)
  bool initialized_ = false;
  bool graveyardEnabled_ = false;

  Status lastStatus_ = Status::Ok;
  long lastSmStatus_ = 0;
  std::string lastMessage_;
};

// RAII collector for intermediate objects, mirroring occt-wasm's BatchScope.
// On normal exit `take()` hands ownership to the caller; if an exception unwinds
// through the scope, the destructor releases everything still held. This is what
// structurally removes "the failure branch forgot to delete the copy"
// (leak archaeology §3.1).
class BatchScope {
 public:
  BatchScope() = default;
  ~BatchScope() {
    for (Id id : held_) Kernel::instance().release(id);
  }
  BatchScope(const BatchScope&) = delete;
  BatchScope& operator=(const BatchScope&) = delete;

  void adopt(Id id) { held_.push_back(id); }
  Id take(Id id) {
    for (auto it = held_.begin(); it != held_.end(); ++it) {
      if (*it == id) {
        held_.erase(it);
        return id;
      }
    }
    return id;
  }
  void releaseAll() {
    for (Id id : held_) Kernel::instance().release(id);
    held_.clear();
  }

 private:
  std::vector<Id> held_;
};

}  // namespace smw

#endif  // SMLIB_WASM_FACADE_SMLIB_KERNEL_H
