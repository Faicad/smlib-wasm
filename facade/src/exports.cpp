// The C-ABI boundary. Every export here obeys two rules:
//
//   1. No C++ exception is ever allowed to escape. Each body is wrapped so that
//      bad_alloc becomes ErrOom and anything else becomes ErrInternal with a
//      message. This is what turns "WeChat kills the process with no stack" into
//      "this statement failed with status N" (plan §5.6).
//
//   2. No pointer crosses the boundary in either direction except as a
//      caller-supplied out-buffer. Object references are always `uint32_t` ids.
//
// Status codes are returned; handles come back through out-params (decision D7:
// status-in-return, id-in-out, matching the occt-wasm C-ABI shape).
//
// This translation unit owns: primitives, booleans, transforms, sub-shape
// capture, the core queries, lifecycle, observability, STEP/STL import and the
// EH probe. geometry.cpp owns curve/surface/face/edge operations; mesh.cpp owns
// tessellation and wireframe.
#include "smw_internal.h"

#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "SmApiBrep.h"
#include "SmApiGeneral.h"
#include "SmApiPrimitives.h"
#include "SmApiQueries.h"
#include "SmApiStepIo.h"
#include "SmApiStlIo.h"
#include "SmAxis2Placement.h"
#include "SmBrep.h"
#include "SmFace.h"
#include "SmTArray.h"

using smw::Id;
using smw::BatchScope;

namespace {
using smw::Kernel;
using smw::Kind;
using smw::Slot;
using smw::Status;
using smw::fail;

Kernel& K() { return Kernel::instance(); }

// Stores a freshly created brep; deletes it when the kernel reported failure.
Status storeCreated(SmBrep* brep, long st, const char* what, Id& outId) {
  if (st != kSmSuccess || brep == nullptr) {
    if (brep != nullptr) delete brep;
    return K().fail(Status::ErrKernel, std::string(what) + " failed", st);
  }
  outId = K().store(Kind::Solid, brep);
  return Status::Ok;
}

}  // namespace

extern "C" {

// Initialize the SM_API context and the arena. Idempotent.
int32_t smw_init(void) {
  SMW_BEGIN
  SmApiCreateContext();
  if (SmApiGetOrCreateContext() == nullptr) {
    return fail(Status::ErrInternal, "SmApiGetOrCreateContext returned null");
  }
  Status st = K().init();
  if (st != Status::Ok) return fail(st, "arena init failed");
  SMW_END
}

// --- primitives -------------------------------------------------------------

int32_t smw_make_box(double x, double y, double z, double dx, double dy,
                     double dz, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmVector3d origin(x, y, z);
  SmBrep* brep = nullptr;
  long st = SmApiCreateBox(origin, dx, dy, dz, brep);
  Id id = 0;
  Status s = storeCreated(brep, st, "SmApiCreateBox", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

int32_t smw_make_sphere(double cx, double cy, double cz, double r,
                        uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmVector3d origin(cx, cy, cz);
  SmBrep* brep = nullptr;
  long st = SmApiCreateSphere(origin, r, brep);
  Id id = 0;
  Status s = storeCreated(brep, st, "SmApiCreateSphere", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

int32_t smw_make_cylinder(double cx, double cy, double cz, double r, double h,
                          uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmVector3d origin(cx, cy, cz);
  SmBrep* brep = nullptr;
  long st = SmApiCreateCylinder(origin, r, h, brep);
  Id id = 0;
  Status s = storeCreated(brep, st, "SmApiCreateCylinder", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

int32_t smw_make_cone(double cx, double cy, double cz, double rBase,
                      double rTop, double h, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmVector3d origin(cx, cy, cz);
  SmBrep* brep = nullptr;
  long st = SmApiCreateCone(origin, rBase, rTop, h, brep);
  Id id = 0;
  Status s = storeCreated(brep, st, "SmApiCreateCone", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

int32_t smw_make_torus(double cx, double cy, double cz, double rMajor,
                       double rMinor, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmVector3d origin(cx, cy, cz);
  SmBrep* brep = nullptr;
  long st = SmApiCreateTorus(origin, rMajor, rMinor, brep);
  Id id = 0;
  Status s = storeCreated(brep, st, "SmApiCreateTorus", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// --- booleans ---------------------------------------------------------------
//
// Value semantics (decision D3): the caller's handles are never consumed. The
// legacy adapter had to deep-copy both operands itself before every boolean and
// then remember which pointer the kernel had deleted; getting that bookkeeping
// wrong is what produced the crash class this project exists to remove. Here the
// copies live in a BatchScope, so every failure path releases them without the
// caller (or a future op) having to remember anything.
namespace {

// Copies `srcPtr` into a fresh brep owned by `scope`.
Status copyOperand(const void* srcPtr, SmBrep*& outCopy, Id& outId,
                   BatchScope& scope, const char* what) {
  SmBrep* copy = nullptr;
  long st = SmApiBrepCopy(static_cast<const SmBrep*>(srcPtr), copy);
  if (st != kSmSuccess || copy == nullptr) {
    if (copy != nullptr) delete copy;
    return K().fail(Status::ErrKernel, std::string(what) + " failed", st);
  }
  outId = K().store(Kind::Solid, copy);
  scope.adopt(outId);
  outCopy = copy;
  return Status::Ok;
}

// Runs one boolean op with copies of both operands.
Status runBoolean(Id idA, Id idB, int op, Id& outId) {
  void* pa = nullptr;
  void* pb = nullptr;
  Status r = K().resolve(idA, Kind::Solid, pa);
  if (r != Status::Ok) return r;
  r = K().resolve(idB, Kind::Solid, pb);
  if (r != Status::Ok) return r;

  BatchScope scope;
  SmBrep* ca = nullptr;
  SmBrep* cb = nullptr;
  Id idCa = 0;
  Id idCb = 0;
  r = copyOperand(pa, ca, idCa, scope, "SmApiBrepCopy(A)");
  if (r != Status::Ok) return r;
  r = copyOperand(pb, cb, idCb, scope, "SmApiBrepCopy(B)");
  if (r != Status::Ok) return r;

  SmBrep* result = nullptr;
  long st = kSmSuccess;
  switch (op) {
    case 0: st = SmApiBooleanUnion(ca, cb, result); break;
    case 1: st = SmApiBooleanDifference(ca, cb, result); break;
    case 2: st = SmApiBooleanIntersection(ca, cb, result); break;
    default: return Status::ErrBadArg;
  }

  if (st != kSmSuccess || result == nullptr) {
    // On failure the contract says both operands remain allocated, so the
    // BatchScope destructor owns both copies and frees them here.
    return K().fail(Status::ErrKernel, "boolean failed", st);
  }

  // On success: `result` aliases ca, and the kernel has already deleted cb.
  // Detaching both slots means neither is freed a second time.
  scope.take(idCa);
  scope.take(idCb);
  K().detach(idCa);
  K().detach(idCb);

  outId = K().store(Kind::Solid, result);
  return Status::Ok;
}

}  // namespace

int32_t smw_fuse(uint32_t a, uint32_t b, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  Id r = 0;
  Status s = runBoolean(a, b, 0, r);
  if (s != Status::Ok) {
    return fail(s, "smw_fuse: " + K().lastMessage());
  }
  *outId = r;
  SMW_END
}

int32_t smw_cut(uint32_t a, uint32_t b, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  Id r = 0;
  Status s = runBoolean(a, b, 1, r);
  if (s != Status::Ok) {
    return fail(s, "smw_cut: " + K().lastMessage());
  }
  *outId = r;
  SMW_END
}

int32_t smw_common(uint32_t a, uint32_t b, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  Id r = 0;
  Status s = runBoolean(a, b, 2, r);
  if (s != Status::Ok) {
    return fail(s, "smw_common: " + K().lastMessage());
  }
  *outId = r;
  SMW_END
}

// N-way boolean over many solids (L1 fuseAll / mergeBreps). `op` is the raw
// SmBooleanOperationType value (SmCoreTypes.h): 1=UNION, 2=INTERSECTION,
// 3=DIFFERENCE, 5=MERGE. Value semantics like the pairwise booleans:
// SmApiMergeBreps consumes its array after validation, so every input is
// deep-copied first and the originals stay live.
int32_t smw_merge_breps(const uint32_t* ids, uint32_t n, uint32_t op,
                        uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (ids == nullptr || n < 2) {
    return fail(Status::ErrBadArg, "smw_merge_breps: need >= 2 solid ids");
  }
  if (op != 1 && op != 2 && op != 3 && op != 5) {
    return fail(Status::ErrBadArg,
                "smw_merge_breps: op must be 1|2|3|5 (SmBooleanOperationType)");
  }

  BatchScope scope;
  std::vector<Id> copyIds;
  SmTArray<SmBrep*> copies;
  copyIds.reserve(n);
  for (uint32_t i = 0; i < n; i++) {
    void* p = nullptr;
    Status r = K().resolve(ids[i], Kind::Solid, p);
    if (r != Status::Ok) {
      return fail(r, "smw_merge_breps: not a live solid id " +
                         std::to_string(ids[i]));
    }
    SmBrep* copy = nullptr;
    Id cid = 0;
    r = copyOperand(p, copy, cid, scope, "SmApiBrepCopy(merge operand)");
    if (r != Status::Ok) {
      return fail(r, "smw_merge_breps: " + K().lastMessage());
    }
    copyIds.push_back(cid);
    copies.Add(copy);
  }

  SmBrep* result = nullptr;
  long st = SmApiMergeBreps(copies, static_cast<SmBooleanOperationType>(op),
                            result);
  if (st != kSmSuccess || result == nullptr) {
    // Validation failures leave the array (and therefore the copies) alive;
    // the BatchScope destructor releases them.
    return fail(Status::ErrKernel, "SmApiMergeBreps failed", st);
  }

  // Success: every copy was drained into the boolean tree, so drop their slots
  // without disposing -- the result owns the surviving geometry now.
  for (Id cid : copyIds) {
    scope.take(cid);
    K().detach(cid);
  }
  *outId = K().store(Kind::Solid, result);
  SMW_END
}

// --- transforms -------------------------------------------------------------

// The transform family accepts Solid, owned Curve and Surface (the SM_API
// functions take SmObject*). Borrowed curves are rejected by
// resolveTransformable: mutating a brep-owned curve behind the brep's back
// would desync its caches. Every successful transform bumps the owner's
// generation (I4): previously captured sub-shape slots are invalidated. They
// are borrowed memory and are NOT freed; further use is rejected with
// ErrStaleSubshape rather than reading through a stale pointer.

int32_t smw_translate(uint32_t id, double dx, double dy, double dz) {
  SMW_BEGIN
  void* p = nullptr;
  Status r = smw::resolveTransformable(id, p);
  if (r != Status::Ok) {
    return fail(r, "smw_translate: id " + std::to_string(id) +
                       " is not a transformable object");
  }
  SmVector3d v(dx, dy, dz);
  long st = SmApiTranslate(static_cast<SmObject*>(p), v);
  if (st != kSmSuccess) return fail(Status::ErrKernel, "SmApiTranslate failed", st);
  K().bumpTopology(id);
  SMW_END
}

int32_t smw_rotate(uint32_t id, double refX, double refY, double refZ,
                   double axisX, double axisY, double axisZ, double angleDeg) {
  SMW_BEGIN
  void* p = nullptr;
  Status r = smw::resolveTransformable(id, p);
  if (r != Status::Ok) {
    return fail(r, "smw_rotate: id " + std::to_string(id) +
                       " is not a transformable object");
  }
  SmVector3d refPt(refX, refY, refZ);
  SmVector3d axis(axisX, axisY, axisZ);
  long st = SmApiRotate(static_cast<SmObject*>(p), refPt, axis, angleDeg);
  if (st != kSmSuccess) return fail(Status::ErrKernel, "SmApiRotate failed", st);
  K().bumpTopology(id);
  SMW_END
}

// A representation-changing Brep scale can replace and delete analytic
// surfaces/curves owned by the Brep (SmApiGeneral.h warning). Callers that
// captured sub-shapes or borrowed curves see them invalidated by the bump.
int32_t smw_scale_by_pt(uint32_t id, double refX, double refY, double refZ,
                        double sx, double sy, double sz) {
  SMW_BEGIN
  void* p = nullptr;
  Status r = smw::resolveTransformable(id, p);
  if (r != Status::Ok) {
    return fail(r, "smw_scale_by_pt: id " + std::to_string(id) +
                       " is not a transformable object");
  }
  SmVector3d refPt(refX, refY, refZ);
  SmVector3d scale(sx, sy, sz);
  long st = SmApiScaleByPt(static_cast<SmObject*>(p), refPt, scale);
  if (st != kSmSuccess) return fail(Status::ErrKernel, "SmApiScaleByPt failed", st);
  K().bumpTopology(id);
  SMW_END
}

// m = 12 doubles, 3x4 row-major [R|t] with standard column-vector semantics
// (p' = R*p + t) -- the same adapter-level contract L1 exposes. SMLib's
// SmBrep::Transform applies the transposed rotation (verified empirically in
// L1's applyMatrix), and the legacy bridge compensates nowhere; the facade
// absorbs that quirk here so callers can pass plain row-major matrices.
int32_t smw_transform_matrix(uint32_t id, const double* m) {
  SMW_BEGIN
  if (m == nullptr) return fail(Status::ErrNullOut, "matrix is null");
  void* p = nullptr;
  Status r = smw::resolveTransformable(id, p);
  if (r != Status::Ok) {
    return fail(r, "smw_transform_matrix: id " + std::to_string(id) +
                       " is not a transformable object");
  }
  double m4[16];
  m4[0] = m[0];   m4[1] = m[4];   m4[2] = m[8];    m4[3] = 0.0;
  m4[4] = m[1];   m4[5] = m[5];   m4[6] = m[9];    m4[7] = 0.0;
  m4[8] = m[2];   m4[9] = m[6];   m4[10] = m[10];  m4[11] = 0.0;
  m4[12] = m[3];  m4[13] = m[7];  m4[14] = m[11];  m4[15] = 1.0;

  const Slot* s = K().find(id);
  long st = kSmSuccess;
  if (s != nullptr && s->kind == Kind::Solid) {
    st = static_cast<SmBrep*>(p)->Transform(
        reinterpret_cast<const double(*)[4]>(m4), TRUE);
  } else {
    // Owned Curve / Surface: rigid placement, the bridge fallback path.
    SmAxis2Placement place;
    place.SetFrom4x4(m4);
    st = SmApiTransform(static_cast<SmObject*>(p), place);
  }
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "transform_matrix failed", st);
  }
  K().bumpTopology(id);
  SMW_END
}

// --- sub-shapes -------------------------------------------------------------

// Captures the faces of a solid as borrowed slots carrying the owner's current
// topology generation (plan §5.4: find-or-create, so repeated captures of the
// same face reuse its id instead of growing the table). `outIds` must hold at
// least `capacity` u32s. If the buffer is too small, returns ErrBadArg and
// writes the needed count.
int32_t smw_get_faces(uint32_t solidId, uint32_t* outIds, uint32_t capacity,
                      uint32_t* outCount) {
  SMW_BEGIN
  if (outIds == nullptr || outCount == nullptr) {
    return fail(Status::ErrNullOut, "outIds/outCount is null");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_get_faces: not a live solid id " + std::to_string(solidId));
  }
  SmTArray<SmFace*> faces;
  long st = SmApiGetFaces(static_cast<SmBrep*>(p), faces);
  if (st != kSmSuccess) return fail(Status::ErrKernel, "SmApiGetFaces failed", st);

  const uint32_t n = static_cast<uint32_t>(faces.GetSize());
  *outCount = n;
  if (n > capacity) return fail(Status::ErrBadArg, "face buffer too small");

  const Slot* owner = K().find(solidId);
  const uint32_t gen = owner != nullptr ? owner->topoGen : 0;
  for (uint32_t i = 0; i < n; i++) {
    // Borrowed: owner != 0 means resolve() checks the generation, and
    // disposePtr() will not delete it.
    outIds[i] = K().findOrCreate(Kind::Face, faces[i], solidId, i, gen);
  }
  SMW_END
}

int32_t smw_face_bbox(uint32_t faceId, int32_t tight, double* out6) {
  SMW_BEGIN
  if (out6 == nullptr) return fail(Status::ErrNullOut, "out6 is null");
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_face_bbox: not a live face id " + std::to_string(faceId));
  }
  SmPoint3d mn, mx;
  long st = SmApiFaceBoundingBox(static_cast<const SmFace*>(p), tight ? 1 : 0, mn, mx);
  if (st != kSmSuccess) return fail(Status::ErrKernel, "SmApiFaceBoundingBox failed", st);
  out6[0] = mn.x;
  out6[1] = mn.y;
  out6[2] = mn.z;
  out6[3] = mx.x;
  out6[4] = mx.y;
  out6[5] = mx.z;
  SMW_END
}

// --- queries ----------------------------------------------------------------

int32_t smw_brep_volume(uint32_t id, double* outVolume) {
  SMW_BEGIN
  if (outVolume == nullptr) return fail(Status::ErrNullOut, "outVolume is null");
  void* p = nullptr;
  Status r = K().resolve(id, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_brep_volume: not a live solid id " + std::to_string(id));
  }
  double vol = 0.0;
  long st = SmApiBrepComputeVolume(static_cast<const SmBrep*>(p), 1.0e-6, vol);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiBrepComputeVolume failed", st);
  }
  *outVolume = vol;
  SMW_END
}

// out6 = [minX, minY, minZ, maxX, maxY, maxZ]
// tight == 0 is the fast loose box, which SM_API expands by the model tolerance
// (about 2e-5 on a 10mm box); tight != 0 calls the exact routine.
int32_t smw_brep_bbox(uint32_t id, int32_t tight, double* out6) {
  SMW_BEGIN
  if (out6 == nullptr) return fail(Status::ErrNullOut, "out6 is null");
  void* p = nullptr;
  Status r = K().resolve(id, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_brep_bbox: not a live solid id " + std::to_string(id));
  }
  SmPoint3d mn, mx;
  long st = SmApiBrepBoundingBox(static_cast<const SmBrep*>(p), tight ? 1 : 0, mn, mx);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiBrepBoundingBox failed", st);
  }
  out6[0] = mn.x;
  out6[1] = mn.y;
  out6[2] = mn.z;
  out6[3] = mx.x;
  out6[4] = mx.y;
  out6[5] = mx.z;
  SMW_END
}

// --- lifetime ---------------------------------------------------------------

int32_t smw_release(uint32_t id) {
  SMW_BEGIN
  if (!K().release(id)) {
    return fail(Status::ErrBadId, "nothing to release for id " + std::to_string(id));
  }
  SMW_END
}

int32_t smw_release_all(void) {
  SMW_BEGIN
  K().releaseAll();
  SMW_END
}

// Test-only tombstone channel: release keeps a graveyard slot so subsequent
// use reports ErrUseAfterRelease(7) instead of collapsing into ErrBadId(2).
// This must not be enabled by production runs; it trades arena sweep space for
// UAF diagnosis (plan P4).
int32_t smw_debug_set_graveyard(uint32_t on) {
  K().setGraveyard(on != 0);
  return static_cast<int32_t>(Status::Ok);
}

// Generational release (mirrors occt-wasm checkpoint/releaseSince).
int32_t smw_checkpoint(uint32_t* outMark) {
  SMW_BEGIN
  if (outMark == nullptr) return fail(Status::ErrNullOut, "outMark is null");
  *outMark = K().checkpoint();
  SMW_END
}

int32_t smw_release_since(uint32_t mark, uint32_t* outReleased) {
  SMW_BEGIN
  uint32_t n = K().releaseSince(mark);
  if (outReleased != nullptr) *outReleased = n;
  SMW_END
}

// Release every live owned slot whose id is not in `keepIds` (u32 array).
// Borrowed sub-shape registrations are governed by their owners: a kept
// owner's sub-shapes stay valid (id stability for face hashes), a released
// owner's sub-shapes die with it. keepIds == nullptr with nKeep == 0
// releases everything owned. Returns the released count via outReleased.
int32_t smw_release_except(const uint32_t* keepIds, uint32_t nKeep,
                           uint32_t* outReleased) {
  SMW_BEGIN
  if (keepIds == nullptr && nKeep != 0) {
    return fail(Status::ErrBadArg,
                "smw_release_except: keepIds is null but nKeep != 0");
  }
  const uint32_t n = K().releaseExcept(keepIds, nKeep);
  if (outReleased != nullptr) *outReleased = n;
  SMW_END
}

// --- observability ----------------------------------------------------------

// 0 when the id is unknown, dead, or a swept registration; otherwise the
// Kind value (1=Solid 2=Face 3=Edge 4=Mesh 5=Curve 6=Surface). Hosts use
// this to tell an owned result they must release from a borrowed sub-shape
// registration they must not.
int32_t smw_kind_of(uint32_t id) {
  SMW_BEGIN
  const Slot* s = K().find(id);
  if (s == nullptr || !s->alive) return 0;
  return static_cast<int32_t>(s->kind);
  SMW_END
}

// kind: 1=Solid 2=Face 3=Edge 4=Mesh 5=Curve 6=Surface
int32_t smw_live_count(uint32_t kind) {
  SMW_BEGIN
  return static_cast<int32_t>(K().liveCount(static_cast<Kind>(kind)));
  SMW_END
}

// out4 = [liveSolids, liveSubshapes, liveMeshes, liveTotal]
int32_t smw_stats(uint32_t* out4) {
  SMW_BEGIN
  if (out4 == nullptr) return fail(Status::ErrNullOut, "out4 is null");
  out4[0] = K().liveCount(Kind::Solid);
  out4[1] = K().liveCount(Kind::Face) + K().liveCount(Kind::Edge);
  out4[2] = K().liveCount(Kind::Mesh);
  out4[3] = K().liveTotal();
  SMW_END
}

int32_t smw_last_status(void) {
  return static_cast<int32_t>(K().lastStatus());
}

int32_t smw_last_sm_status(void) {
  return static_cast<int32_t>(K().lastSmStatus());
}

// Copies the last error message into buf; returns the number of bytes written
// (excluding NUL), or the required length if buf is too small.
int32_t smw_last_message(char* buf, uint32_t cap) {
  const std::string& m = K().lastMessage();
  const uint32_t need = static_cast<uint32_t>(m.size());
  if (buf == nullptr || cap == 0) return static_cast<int32_t>(need);
  const uint32_t n = need + 1 <= cap ? need + 1 : cap;
  std::memcpy(buf, m.c_str(), n);
  buf[n - 1] = '\0';
  return static_cast<int32_t>(need);
}

// Leak triage (plan §5.6): one line per live slot, "id=7 kind=Solid owner=0
// index=0 gen=1". Same two-call contract as smw_last_message: pass buf=null
// (or cap=0) to learn the required size.
int32_t smw_dump_leaks(char* buf, uint32_t cap) {
  const std::string d = K().dumpLive();
  const uint32_t need = static_cast<uint32_t>(d.size());
  if (buf == nullptr || cap == 0) return static_cast<int32_t>(need);
  const uint32_t n = need + 1 <= cap ? need + 1 : cap;
  std::memcpy(buf, d.c_str(), n);
  buf[n - 1] = '\0';
  return static_cast<int32_t>(need);
}

// --- STEP / STL IO ----------------------------------------------------------

// STEP AP203 import. `tol <= 0` selects the kernel default (1e-4). The
// returned solid is arena-owned.
int32_t smw_import_step(const uint8_t* data, uint32_t nBytes, double tol,
                        uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (data == nullptr || nBytes == 0) {
    return fail(Status::ErrBadArg, "smw_import_step: empty payload");
  }
  unsigned st = 0;
  const unsigned brepRaw = SmApiImportStepEx(
      static_cast<unsigned>(reinterpret_cast<uintptr_t>(data)), nBytes, tol,
      &st);
  if (st != static_cast<unsigned>(kSmSuccess) || brepRaw == 0) {
    std::string msg = "SmApiImportStepEx failed";
    const char* le = SmApiStepLastError();
    if (le != nullptr && le[0] != '\0') msg += ": " + std::string(le);
    return fail(Status::ErrKernel, msg, static_cast<long>(st));
  }
  *outId = K().store(Kind::Solid,
                     reinterpret_cast<void*>(static_cast<uintptr_t>(brepRaw)));
  SMW_END
}

// STEP AP203 export, two-call protocol: pass buf=nullptr first to learn the
// byte count in *outNeeded, then call again with a buffer of (at least) that
// size. The kernel-side serialization buffer is freed before returning either
// way, so a skipped second call leaks nothing.
int32_t smw_export_step(uint32_t id, int32_t schema, char* buf, uint32_t cap,
                        uint32_t* outNeeded) {
  SMW_BEGIN
  if (outNeeded == nullptr) return fail(Status::ErrNullOut, "outNeeded is null");
  void* p = nullptr;
  Status r = K().resolve(id, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_export_step: not a live solid id " + std::to_string(id));
  }
  unsigned nBytes = 0;
  unsigned st = 0;
  const unsigned bufRaw = SmApiExportStepEx(
      static_cast<unsigned>(reinterpret_cast<uintptr_t>(p)),
      static_cast<int>(schema), &nBytes, &st);
  if (st != static_cast<unsigned>(kSmSuccess) || bufRaw == 0 || nBytes == 0) {
    return fail(Status::ErrKernel, "SmApiExportStepEx failed",
                static_cast<long>(st));
  }
  unsigned char* src =
      reinterpret_cast<unsigned char*>(static_cast<uintptr_t>(bufRaw));
  *outNeeded = nBytes;
  if (buf == nullptr) {
    ::free(src);  // size query: caller retries with the right buffer
    return static_cast<int32_t>(Status::Ok);
  }
  if (cap < nBytes) {
    ::free(src);
    return fail(Status::ErrBadArg, "smw_export_step: buffer too small");
  }
  std::memcpy(buf, src, nBytes);
  ::free(src);
  SMW_END
}

// STL import (binary or ASCII, auto-detected by the kernel). Vertices within
// `tol` are welded; `tol <= 0` selects the kernel default (1e-6).
int32_t smw_import_stl(const uint8_t* data, uint32_t nBytes, double tol,
                       uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (data == nullptr || nBytes == 0) {
    return fail(Status::ErrBadArg, "smw_import_stl: empty payload");
  }
  unsigned st = 0;
  const unsigned brepRaw = SmApiImportStlEx(
      static_cast<unsigned>(reinterpret_cast<uintptr_t>(data)), nBytes, tol,
      &st);
  if (st != static_cast<unsigned>(kSmSuccess) || brepRaw == 0) {
    return fail(Status::ErrKernel, "SmApiImportStlEx failed",
                static_cast<long>(st));
  }
  *outId = K().store(Kind::Solid,
                     reinterpret_cast<void*>(static_cast<uintptr_t>(brepRaw)));
  SMW_END
}

// --- exception-handling probe -----------------------------------------------
//
// Throw and catch entirely inside wasm. If a host cannot run native wasm EH,
// this call (not the geometry) is where it shows up: either the module fails to
// validate at load time, or this call traps. Returns 0 when EH works.
int32_t smw_probe_eh(void) {
  try {
    throw std::runtime_error("smw_probe_eh");
  } catch (const std::exception&) {
    return 0;
  }
  return 1;
}

}  // extern "C"
