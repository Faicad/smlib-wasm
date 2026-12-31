// Geometry surface of the facade (plan §5.3, §5.4): everything that creates,
// captures or evaluates curves, faces and surfaces, plus the value-semantics
// solid operations the L1 adapter exposed and the two in-place mutators.
//
// The ownership rules that shape this file:
//
//   * Creators return OWNED slots (Curve / Surface / Solid, owner == 0). A
//     failed creator deletes its result before returning, so nothing leaks.
//   * get_edges / face_loops / edge_to_curve capture BORROWED sub-shapes
//     (owner != 0, plan §5.4 find-or-create). Disposing one is a no-op; using
//     one after the owner's topology moved on is ErrStaleSubshape (I3), never
//     a read through a dead pointer.
//   * Solid ops the kernel mutates in place (fillet / chamfer / heal / cut)
//     run on a deep COPY (decision D3): the caller's handle is never consumed
//     and a BatchScope releases the copy if anything throws. The original is
//     not bumped -- it did not change.
//   * planar_faces consumes its curves on success: those slots are tombstoned,
//     not released (SmApiTrimmedSurfaces.h:58-60). On failure the curves stay
//     caller-owned and the slots stay live.
//   * section_plane curves are caller-owned either way: stored when the caller
//     supplied a big enough buffer, deleted when it did not (size query) or
//     when the buffer was too small.
//   * stitch_solid rewrites the owner's edge topology, so it bumps (I4).
//     unify_normals flips face orientations in place; SmFace pointers and the
//     edge/face ordering survive, so captured slots stay valid and no bump is
//     needed.
#include "smw_internal.h"

#include <cmath>
#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

#include "SmApiBrep.h"
#include "SmApiCurves.h"
#include "SmApiFillets.h"
#include "SmApiGeneral.h"
#include "SmApiHeal.h"
#include "SmApiIntersectors.h"
#include "SmApiPrimitives.h"
#include "SmApiQueries.h"
#include "SmApiSurfaces.h"
#include "SmApiTrimmedSurfaces.h"
#include "SmBSplineCurve.h"
#include "SmBSplineSurface.h"
#include "SmBrep.h"
#include "SmCircle.h"
#include "SmCone.h"
#include "SmCurve.h"
#include "SmCylinder.h"
#include "SmEdge.h"
#include "SmEllipse.h"
#include "SmExtent2d.h"
#include "SmFace.h"
#include "SmHyperbola.h"
#include "SmLine.h"
#include "SmOffsetCurve.h"
#include "SmOffsetSurface.h"
#include "SmParabola.h"
#include "SmPlane.h"
#include "SmSphere.h"
#include "SmSurfOfExtrusion.h"
#include "SmSurfOfRevolution.h"
#include "SmSurface.h"
#include "SmTArray.h"
#include "SmTorus.h"

using smw::Id;
using smw::BatchScope;

namespace {
using smw::Kernel;
using smw::Kind;
using smw::Slot;
using smw::Status;
using smw::fail;

Kernel& K() { return Kernel::instance(); }

constexpr uint32_t kNoEdgeIndex = 0xFFFFFFFFu;

// Stores a freshly created object; deletes it when the kernel reported
// failure so a failed creator never leaks. One wrapper per payload type
// because `delete` must see the static type with the virtual destructor.
Status storeSolid(SmBrep* obj, long st, const char* what, Id& outId) {
  if (st != kSmSuccess || obj == nullptr) {
    if (obj != nullptr) delete obj;
    return K().fail(Status::ErrKernel, std::string(what) + " failed", st);
  }
  outId = K().store(Kind::Solid, obj);
  return Status::Ok;
}

Status storeCurve(SmCurve* obj, long st, const char* what, Id& outId) {
  if (st != kSmSuccess || obj == nullptr) {
    if (obj != nullptr) delete obj;
    return K().fail(Status::ErrKernel, std::string(what) + " failed", st);
  }
  outId = K().store(Kind::Curve, obj);
  return Status::Ok;
}

Status storeSurface(SmSurface* obj, long st, const char* what, Id& outId) {
  if (st != kSmSuccess || obj == nullptr) {
    if (obj != nullptr) delete obj;
    return K().fail(Status::ErrKernel, std::string(what) + " failed", st);
  }
  outId = K().store(Kind::Surface, obj);
  return Status::Ok;
}

// Deep-copies a solid into a slot adopted by `scope` (value semantics, D3).
Status copySolid(const SmBrep* src, const char* what, SmBrep*& outCopy,
                 Id& outId, BatchScope& scope) {
  SmBrep* copy = nullptr;
  long st = SmApiBrepCopy(src, copy);
  if (st != kSmSuccess || copy == nullptr) {
    if (copy != nullptr) delete copy;
    return K().fail(Status::ErrKernel, std::string(what) + " failed", st);
  }
  outId = K().store(Kind::Solid, copy);
  scope.adopt(outId);
  outCopy = copy;
  return Status::Ok;
}

// Resolves an id that may be an Edge slot or a Curve slot into the underlying
// SmCurve plus its evaluation interval. Edge slots use the edge's own trimmed
// interval (SmEdge.h:330); Curve slots use the curve's natural interval
// (SmCurve.h:467) -- not the (0,1) the legacy bridge substituted for bare
// curve handles, which was wrong for every curve created through this facade.
Status resolveEdgeOrCurve(Id id, const char* what, SmCurve*& outCurve,
                          SmExtent1d& outIvl) {
  void* p = nullptr;
  Status r = K().resolve(id, Kind::Edge, p);
  if (r == Status::Ok) {
    SmEdge* e = static_cast<SmEdge*>(p);
    SmCurve* c = e->GetCurve();
    if (c == nullptr) {
      return K().fail(Status::ErrKernel,
                      std::string(what) + ": edge has no curve");
    }
    outCurve = c;
    outIvl = e->GetInterval();
    return Status::Ok;
  }
  if (r != Status::ErrWrongKind) {
    return K().fail(r, std::string(what) + ": bad edge id " +
                           std::to_string(id));
  }
  r = K().resolve(id, Kind::Curve, p);
  if (r != Status::Ok) {
    return K().fail(r, std::string(what) + ": id " + std::to_string(id) +
                           " is not an edge or curve");
  }
  SmCurve* c = static_cast<SmCurve*>(p);
  outCurve = c;
  outIvl = c->GetNaturalInterval();
  return Status::Ok;
}

// Same acceptance (Edge or Curve) without the interval, for the evaluators
// that only need the SmCurve.
Status resolveCurveLike(Id id, const char* what, SmCurve*& outCurve) {
  SmExtent1d ivl(0.0, 0.0);
  return resolveEdgeOrCurve(id, what, outCurve, ivl);
}

// Fills an SmTArray<SmCurve*> from id slots. Sweeps, lofts and planar_faces
// accept Edge ids as well as Curve ids: the SM_API sweep/skin functions copy
// their inputs ("rCurvesToSweep are copied, not consumed"), so a borrowed
// edge curve is safe to hand over without giving up the slot.
Status resolveCurveArray(const uint32_t* ids, uint32_t n, const char* what,
                         SmTArray<SmCurve*>& out) {
  for (uint32_t i = 0; i < n; i++) {
    SmCurve* c = nullptr;
    Status r = resolveCurveLike(ids[i], what, c);
    if (r != Status::Ok) return r;
    out.Add(c);
  }
  return Status::Ok;
}

}  // namespace

extern "C" {

// --- curve / surface creators ------------------------------------------------

int32_t smw_make_line_segment(double x0, double y0, double z0, double x1,
                              double y1, double z1, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmPoint3d a(x0, y0, z0);
  SmPoint3d b(x1, y1, z1);
  SmLine* line = nullptr;
  long st = SmApiCreateLineSegment(a, b, line);
  Id id = 0;
  Status s = storeCurve(line, st, "SmApiCreateLineSegment", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Circle as a NURBS (the SmApiCurves.h:54 overload), matching L1 makeCircle:
// downstream ops (sweeps, lofts) want BSpline curves, not analytic conics.
int32_t smw_make_circle(double cx, double cy, double cz, double r,
                        uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmPoint3d center(cx, cy, cz);
  SmBSplineCurve* c = nullptr;
  long st = SmApiCreateCircle(center, r, c);
  Id id = 0;
  Status s = storeCurve(c, st, "SmApiCreateCircle", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Circular arc from start to end angle (degrees) as a NURBS.
int32_t smw_make_arc(double cx, double cy, double cz, double r,
                     double startAngleDeg, double endAngleDeg,
                     uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmPoint3d center(cx, cy, cz);
  SmBSplineCurve* c = nullptr;
  long st = SmApiCreateArc(center, r, startAngleDeg, endAngleDeg, c);
  Id id = 0;
  Status s = storeCurve(c, st, "SmApiCreateArc", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Helix along +Z from the base point. turns may be fractional; the kernel
// verifies the fit against tol and fails tightly if it cannot meet it.
int32_t smw_make_helix(double ox, double oy, double oz, double height,
                       double rStart, double rEnd, double turns,
                       int32_t rightHanded, double tol, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  SmPoint3d origin(ox, oy, oz);
  SmBSplineCurve* c = nullptr;
  long st = SmApiCreateHelix(origin, height, rStart, rEnd, turns,
                             rightHanded ? TRUE : FALSE, tol, c);
  Id id = 0;
  Status s = storeCurve(c, st, "SmApiCreateHelix", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Interpolating cubic through n >= 4 points. paramType: 0=uniform,
// 1=chord-length, 2=centripetal (SmCurveParameterizationType). The
// distance-based parameterizations reject coincident successive points; the
// kernel reports that as SM_ERR_INVALID_INPUT -> ErrKernel.
int32_t smw_curve_interp_points(const double* pts3, uint32_t n,
                                uint32_t paramType, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (pts3 == nullptr || n < 4) {
    return fail(Status::ErrBadArg,
                "smw_curve_interp_points: need >= 4 points");
  }
  if (paramType > 2) {
    return fail(Status::ErrBadArg,
                "smw_curve_interp_points: paramType must be 0|1|2");
  }
  SmTArray<SmPoint3d> pts;
  for (uint32_t i = 0; i < n; i++) {
    pts.Add(SmPoint3d(pts3[i * 3], pts3[i * 3 + 1], pts3[i * 3 + 2]));
  }
  SmCurve* c = nullptr;
  long st = SmApiCreateCurveInterpPoints(
      pts, c, static_cast<SmCurveParameterizationType>(paramType));
  Id id = 0;
  Status s = storeCurve(c, st, "SmApiCreateCurveInterpPoints", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Approximating fit through n >= 2 points (kernel picks the parameterization).
int32_t smw_curve_approx_points(const double* pts3, uint32_t n,
                                uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (pts3 == nullptr || n < 2) {
    return fail(Status::ErrBadArg,
                "smw_curve_approx_points: need >= 2 points");
  }
  SmTArray<SmPoint3d> pts;
  for (uint32_t i = 0; i < n; i++) {
    pts.Add(SmPoint3d(pts3[i * 3], pts3[i * 3 + 1], pts3[i * 3 + 2]));
  }
  SmCurve* c = nullptr;
  long st = SmApiCreateCurveApproxPoints(pts, c);
  Id id = 0;
  Status s = storeCurve(c, st, "SmApiCreateCurveApproxPoints", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Raw NURBS curve: control points, knot vector with multiplicities, optional
// weights (rational), degree and curve form.
//   form: 0=polyline 1=circular 2=elliptic 3=parabolic 4=hyperbolic
//         5=helical 6=unspecified (SmBSplineCurveForm)
// Weights are used only when a non-null array with nWts > 0 is supplied;
// end-knot multiplicities must be degree+1 (kernel-validated).
int32_t smw_make_canonical_curve(const double* pts3, uint32_t nPts,
                                 const double* knots, uint32_t nKnots,
                                 const uint32_t* mults, uint32_t nMults,
                                 const double* weights, uint32_t nWts,
                                 uint32_t degree, uint32_t form,
                                 uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (pts3 == nullptr || nPts == 0 || knots == nullptr || nKnots == 0 ||
      mults == nullptr || nMults == 0) {
    return fail(Status::ErrBadArg,
                "smw_make_canonical_curve: points, knots and "
                "multiplicities are required");
  }
  if (form > 6) {
    return fail(Status::ErrBadArg,
                "smw_make_canonical_curve: form must be 0..6");
  }
  SmTArray<SmPoint3d> pts;
  for (uint32_t i = 0; i < nPts; i++) {
    pts.Add(SmPoint3d(pts3[i * 3], pts3[i * 3 + 1], pts3[i * 3 + 2]));
  }
  SmTArray<double> ks;
  for (uint32_t i = 0; i < nKnots; i++) ks.Add(knots[i]);
  SmTArray<ULONG> ms;
  for (uint32_t i = 0; i < nMults; i++) ms.Add(static_cast<ULONG>(mults[i]));
  SmTArray<double> ws;
  SmTArray<double>* wsPtr = nullptr;
  if (weights != nullptr && nWts > 0) {
    for (uint32_t i = 0; i < nWts; i++) ws.Add(weights[i]);
    wsPtr = &ws;
  }
  SmBSplineCurve* c = nullptr;
  long st = SmApiCreateCanonicalCurve(
      pts, ks, ms, wsPtr, static_cast<ULONG>(degree),
      static_cast<SmBSplineCurveForm>(form), c);
  Id id = 0;
  Status s = storeCurve(c, st, "SmApiCreateCanonicalCurve", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Bicubic surface through points ordered P[row][col] = p[row*cols + col]
// (SmApiCreateSurfaceFromOrderedPoints). Result is an OWNED Surface slot --
// the only surface producer in the facade.
int32_t smw_surface_from_points(const double* pts3, uint32_t n, uint32_t rows,
                                uint32_t cols, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (pts3 == nullptr || rows == 0 || cols == 0) {
    return fail(Status::ErrBadArg,
                "smw_surface_from_points: points, rows and cols are required");
  }
  if (static_cast<uint64_t>(rows) * static_cast<uint64_t>(cols) !=
      static_cast<uint64_t>(n)) {
    return fail(Status::ErrBadArg,
                "smw_surface_from_points: rows*cols must equal point count");
  }
  SmTArray<SmPoint3d> pts;
  for (uint32_t i = 0; i < n; i++) {
    pts.Add(SmPoint3d(pts3[i * 3], pts3[i * 3 + 1], pts3[i * 3 + 2]));
  }
  SmSurface* srf = nullptr;
  long st = SmApiCreateSurfaceFromOrderedPoints(
      pts, static_cast<ULONG>(rows), static_cast<ULONG>(cols), srf);
  Id id = 0;
  Status s = storeSurface(srf, st, "SmApiCreateSurfaceFromOrderedPoints", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// --- solid constructors from curves ------------------------------------------

// Planar face(s) bounded by closed loop(s) of planar curves. SmApiCreate-
// PlanarFaces consumes its curves on success (SmApiTrimmedSurfaces.h:58-60):
// the result's edges take over the SmCurve objects by flipping each curve's
// owner back-pointer (SmEdge::SetCurve), and ~SmEdge deletes a curve only
// when the curve's owner back-pointer still points at that edge. A brep-
// owned (borrowed) curve is therefore safe to hand over: when the old owner
// is released its edge destructors see owner != this and skip the delete;
// the result deletes the curve exactly once. This mirrors L1's
// addHolesInFace, which fed faceOuterCurves (borrowed) straight through.
// Success contract: owned Curve slots (owner == 0) are tombstoned; borrowed
// slots keep their owner bookkeeping and die with their owner's cascade.
// Failure contract: slots stay live. A borrowed curve already installed in
// the kernel's partial brep has its owner back-pointer cleared on detach, so
// it leaks its object when the old owner dies (failure path only; L1 had the
// same leak). Batch releases (release_all / release_except / release_since)
// run in ascending id order, so the old owner is always deleted before the
// result. A direct release of the result while the old owner stays live
// dangles the old owner's edges -- the same exposure L1's raw pointers had.
int32_t smw_planar_faces(const uint32_t* curveIds, uint32_t n,
                         uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (curveIds == nullptr || n == 0) {
    return fail(Status::ErrBadArg, "smw_planar_faces: need >= 1 curve id");
  }
  SmTArray<SmCurve*> curves;
  for (uint32_t i = 0; i < n; i++) {
    void* p = nullptr;
    Status r = K().resolve(curveIds[i], Kind::Curve, p);
    if (r != Status::Ok) {
      return fail(r, "smw_planar_faces: not a live curve id " +
                         std::to_string(curveIds[i]));
    }
    curves.Add(static_cast<SmCurve*>(p));
  }
  SmBrep* result = nullptr;
  long st = SmApiCreatePlanarFaces(curves, result);
  if (st != kSmSuccess || result == nullptr) {
    // Failure contract: curves stay caller-owned, slots stay live.
    return fail(Status::ErrKernel, "SmApiCreatePlanarFaces failed", st);
  }
  // Success contract: the result owns the curves now. Owned slots must stop
  // being releasable without a double free, so they die tombstone-style;
  // borrowed slots keep their owner bookkeeping (their objects moved to the
  // result through the owner back-pointer).
  for (uint32_t i = 0; i < n; i++) {
    const Slot* s = K().find(curveIds[i]);
    if (s != nullptr && s->owner == 0) K().tombstone(curveIds[i]);
  }
  *outId = K().store(Kind::Solid, result);
  SMW_END
}

// Extrusion of curves along a direction. `dist` may be negative: the sign
// folds into the direction (dist < 0 sweeps along -dir). The direction is
// normalized here because the kernel does not (L1's extrude normalized before
// calling; a zero direction is rejected up front), and the distance is kept
// non-negative because the kernel infinite-loops on a negative sweep distance
// (L1 always passed Math.hypot, a magnitude).
int32_t smw_linear_sweep(const uint32_t* curveIds, uint32_t n, double dx,
                         double dy, double dz, double dist, int32_t cap,
                         uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (curveIds == nullptr || n == 0) {
    return fail(Status::ErrBadArg, "smw_linear_sweep: need >= 1 curve id");
  }
  const double mag = std::sqrt(dx * dx + dy * dy + dz * dz);
  if (!(mag > 0.0)) {
    return fail(Status::ErrBadArg, "smw_linear_sweep: direction is zero");
  }
  double ux = dx / mag;
  double uy = dy / mag;
  double uz = dz / mag;
  if (dist < 0.0) {
    ux = -ux;
    uy = -uy;
    uz = -uz;
    dist = -dist;
  }
  SmVector3d dir(ux, uy, uz);
  SmTArray<SmCurve*> curves;
  Status r = resolveCurveArray(curveIds, n, "smw_linear_sweep", curves);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmBrep* result = nullptr;
  long st =
      SmApiCreateLinearSweep(curves, dir, dist, cap ? TRUE : FALSE, result);
  Id id = 0;
  Status s = storeSolid(result, st, "SmApiCreateLinearSweep", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Revolution of curves around an axis through a base point. Axis is passed
// through unnormalized (L1 revolveVec parity); only the zero axis is
// rejected. angleDeg may exceed 360.
int32_t smw_rotational_sweep(const uint32_t* curveIds, uint32_t n, double bx,
                             double by, double bz, double ax, double ay,
                             double az, double angleDeg, int32_t cap,
                             uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (curveIds == nullptr || n == 0) {
    return fail(Status::ErrBadArg,
                "smw_rotational_sweep: need >= 1 curve id");
  }
  if (ax == 0.0 && ay == 0.0 && az == 0.0) {
    return fail(Status::ErrBadArg, "smw_rotational_sweep: axis is zero");
  }
  SmPoint3d basePt(bx, by, bz);
  SmVector3d axis(ax, ay, az);
  SmTArray<SmCurve*> curves;
  Status r =
      resolveCurveArray(curveIds, n, "smw_rotational_sweep", curves);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmBrep* result = nullptr;
  long st = SmApiCreateRotationalSweep(curves, basePt, axis, angleDeg,
                                       cap ? TRUE : FALSE, result);
  Id id = 0;
  Status s = storeSolid(result, st, "SmApiCreateRotationalSweep", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Loft (skin) through >= 2 profiles. `counts[i]` curves belong to profile i;
// the counts must sum to nCurves. degree: 1=linear 2=quadratic 3=cubic in
// the loft direction. cap caps only the first and last profiles.
// Inputs are copied by the kernel ("caller retains ownership"), so Edge ids
// are as acceptable here as Curve ids.
int32_t smw_loft(const uint32_t* counts, uint32_t nProfiles,
                 const uint32_t* curveIds, uint32_t nCurves, uint32_t degree,
                 int32_t cap, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (counts == nullptr || nProfiles < 2) {
    return fail(Status::ErrBadArg, "smw_loft: need >= 2 profiles");
  }
  if (curveIds == nullptr || nCurves == 0) {
    return fail(Status::ErrBadArg, "smw_loft: need >= 1 curve id");
  }
  if (degree < 1 || degree > 3) {
    return fail(Status::ErrBadArg, "smw_loft: degree must be 1|2|3");
  }
  uint64_t sum = 0;
  SmTArray<ULONG> perProfile;
  for (uint32_t i = 0; i < nProfiles; i++) {
    if (counts[i] == 0) {
      return fail(Status::ErrBadArg, "smw_loft: profile " +
                                         std::to_string(i) +
                                         " has no curves");
    }
    sum += counts[i];
    perProfile.Add(static_cast<ULONG>(counts[i]));
  }
  if (sum != static_cast<uint64_t>(nCurves)) {
    return fail(Status::ErrBadArg,
                "smw_loft: profile counts must sum to nCurves");
  }
  SmTArray<SmCurve*> curves;
  Status r = resolveCurveArray(curveIds, nCurves, "smw_loft", curves);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmTArray<const SmCurve*> constCurves;
  for (ULONG i = 0; i < curves.GetSize(); ++i) constCurves.Add(curves[i]);
  SmBrep* result = nullptr;
  long st = SmApiCreateSkinPrimitive(
      perProfile, constCurves, static_cast<ULONG>(degree),
      cap ? TRUE : FALSE, result, nullptr, nullptr, nullptr);
  Id id = 0;
  Status s = storeSolid(result, st, "SmApiCreateSkinPrimitive", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// Sweeps a coplanar closed profile along an ordered planar path — the general
// "extrude along a curve" op that linear_sweep (straight) and loft (sections)
// cannot express.
//
// SMLib's SmApiCreateSweepAlongPlanarPath is a *pure producer*: inputs are
// unchanged (so the caller's profile/path curve slots stay live and are not
// tombstoned, unlike smw_planar_faces which consumes owned curves).
//
// `moveProfile`: TRUE anchors the profile's bbox centre to the path start,
// FALSE anchors the first profile-curve point there. The kernel ALWAYS
// relocates the profile to the path start — that is the only anchoring it
// offers — so a profile drawn off the path start is translated. L1's occt
// path (sweepPipeShell) does not relocate; callers that need the profile to
// stay put must keep it at the path start (the normal sketch-on-origin case).
//
// `capEnds`: 0 none, 1 profile/start, 2 far/path, 3 both. A solid needs 3 for
// an open path (the closed-path case ignores it).
int32_t smw_sweep_planar_path(const uint32_t* profileIds, uint32_t nProfile,
                              const uint32_t* pathIds, uint32_t nPath,
                              int32_t moveProfile, int32_t capEnds,
                              uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (!K().initialized()) {
    return fail(Status::ErrNotInitialized, "call smw_init first");
  }
  if (profileIds == nullptr || nProfile == 0) {
    return fail(Status::ErrBadArg,
                "smw_sweep_planar_path: need >= 1 profile curve id");
  }
  if (pathIds == nullptr || nPath == 0) {
    return fail(Status::ErrBadArg,
                "smw_sweep_planar_path: need >= 1 path curve id");
  }
  if (capEnds < 0 || capEnds > 3) {
    return fail(Status::ErrBadArg,
                "smw_sweep_planar_path: capEnds must be 0|1|2|3");
  }
  SmTArray<SmCurve*> profile;
  Status r = resolveCurveArray(profileIds, nProfile, "smw_sweep_planar_path",
                               profile);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmTArray<SmCurve*> path;
  r = resolveCurveArray(pathIds, nPath, "smw_sweep_planar_path", path);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmBrep* result = nullptr;
  long st = SmApiCreateSweepAlongPlanarPath(profile, path,
                                            moveProfile ? TRUE : FALSE,
                                            capEnds, result);
  Id id = 0;
  Status s =
      storeSolid(result, st, "SmApiCreateSweepAlongPlanarPath", id);
  if (s != Status::Ok) return static_cast<int32_t>(s);
  *outId = id;
  SMW_END
}

// --- sub-shape capture -------------------------------------------------------
// Captures the solid's edges as borrowed Edge slots (find-or-create, plan
// §5.4). Same two-call shape as smw_get_faces: on a too-small buffer the
// needed count is still written, then ErrBadArg is returned.
int32_t smw_get_edges(uint32_t solidId, uint32_t* outIds, uint32_t capacity,
                      uint32_t* outCount) {
  SMW_BEGIN
  if (outIds == nullptr || outCount == nullptr) {
    return fail(Status::ErrNullOut, "outIds/outCount is null");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_get_edges: not a live solid id " +
                       std::to_string(solidId));
  }
  SmTArray<SmEdge*> edges;
  long st = SmApiGetEdges(static_cast<SmBrep*>(p), edges);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiGetEdges failed", st);
  }
  const uint32_t n = static_cast<uint32_t>(edges.GetSize());
  *outCount = n;
  if (n > capacity) {
    return fail(Status::ErrBadArg, "edge buffer too small");
  }
  const Slot* owner = K().find(solidId);
  const uint32_t gen = owner != nullptr ? owner->topoGen : 0;
  for (uint32_t i = 0; i < n; i++) {
    outIds[i] = K().findOrCreate(Kind::Edge, edges[i], solidId, i, gen);
  }
  SMW_END
}

// Face boundary loops, two-call protocol:
//   1. smw_face_loops(faceId, nullptr, 0, &needed) -> Ok, needed = total
//   2. smw_face_loops(faceId, buf, cap, &needed)   -> fills buf
// buf layout (u32 words): { numLoops, numOccurrences, numOccurrences,
// counts[numLoops], edgeIds[numOccurrences], orients[numOccurrences] }
// orients: 0 = SM_OT_SAME, 1 = SM_OT_OPPOSITE. Edge ids are the same slots
// smw_get_edges / smw_wireframe hand out (keyed by the owner's GetEdges
// order), so callers can correlate loops with edges across calls.
int32_t smw_face_loops(uint32_t faceId, uint32_t* buf, uint32_t capWords,
                       uint32_t* outNeeded) {
  SMW_BEGIN
  if (outNeeded == nullptr) {
    return fail(Status::ErrNullOut, "outNeeded is null");
  }
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_face_loops: not a live face id " +
                       std::to_string(faceId));
  }
  SmFace* face = static_cast<SmFace*>(p);
  SmTArray<ULONG> counts;
  SmTArray<SmEdge*> edges;
  SmTArray<SmOrientType> orients;
  long st = SmApiFaceGetBoundaryLoops(face, counts, edges, orients);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiFaceGetBoundaryLoops failed", st);
  }
  const uint32_t nL = static_cast<uint32_t>(counts.GetSize());
  const uint32_t nO = static_cast<uint32_t>(edges.GetSize());
  if (nO != static_cast<uint32_t>(orients.GetSize())) {
    return fail(Status::ErrInternal,
                "SmApiFaceGetBoundaryLoops returned mismatched arrays");
  }
  const uint32_t total = 3 + nL + 2 * nO;
  *outNeeded = total;
  if (buf == nullptr) {
    return static_cast<int32_t>(Status::Ok);  // size query
  }
  if (capWords < total) {
    return fail(Status::ErrBadArg, "face_loops buffer too small");
  }

  // Owner bookkeeping for the Edge slot ids: same owner/index/generation
  // key as smw_get_edges, so ids are shared, not duplicated.
  const Slot* fs = K().find(faceId);
  const Id ownerId = fs != nullptr ? fs->owner : 0;
  if (ownerId == 0) {
    return fail(Status::ErrInternal, "face_loops: face slot has no owner");
  }
  void* op = nullptr;
  Status orr = K().resolve(ownerId, Kind::Solid, op);
  if (orr != Status::Ok) {
    return fail(orr, "face_loops: owner solid is not live");
  }
  SmTArray<SmEdge*> ownerEdges;
  long ost = SmApiGetEdges(static_cast<SmBrep*>(op), ownerEdges);
  if (ost != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiGetEdges(owner) failed", ost);
  }
  std::unordered_map<const SmEdge*, uint32_t> edgeIndex;
  edgeIndex.reserve(ownerEdges.GetSize());
  for (ULONG i = 0; i < ownerEdges.GetSize(); ++i) {
    edgeIndex.emplace(ownerEdges[i], static_cast<uint32_t>(i));
  }
  const Slot* ownerSlot = K().find(ownerId);
  const uint32_t gen = ownerSlot != nullptr ? ownerSlot->topoGen : 0;

  buf[0] = nL;
  buf[1] = nO;
  buf[2] = nO;
  uint32_t* pCounts = buf + 3;
  uint32_t* pEdges = pCounts + nL;
  uint32_t* pOrients = pEdges + nO;
  for (uint32_t i = 0; i < nL; i++) {
    pCounts[i] = static_cast<uint32_t>(counts[i]);
  }
  for (uint32_t i = 0; i < nO; i++) {
    SmEdge* e = edges[i];
    const auto it = edgeIndex.find(e);
    const uint32_t index = it != edgeIndex.end() ? it->second : kNoEdgeIndex;
    pEdges[i] = K().findOrCreate(Kind::Edge, e, ownerId, index, gen);
    pOrients[i] = (orients[i] == SM_OT_OPPOSITE) ? 1u : 0u;
  }
  SMW_END
}

// Unified edge -> curve: an Edge slot maps to a borrowed Curve slot for its
// curve (find-or-create against the edge's own owner/index/generation); a
// Curve slot maps to itself. This is what lets callers feed captured edges
// into sweeps, lofts and planar_faces without a facade-side copy.
int32_t smw_edge_to_curve(uint32_t edgeOrCurveId, uint32_t* outCurveId) {
  SMW_BEGIN
  if (outCurveId == nullptr) {
    return fail(Status::ErrNullOut, "outCurveId is null");
  }
  void* p = nullptr;
  Status r = K().resolve(edgeOrCurveId, Kind::Curve, p);
  if (r == Status::Ok) {
    *outCurveId = edgeOrCurveId;  // already a curve slot: identity
    return static_cast<int32_t>(Status::Ok);
  }
  if (r != Status::ErrWrongKind) {
    return fail(r, "smw_edge_to_curve: bad curve id " +
                       std::to_string(edgeOrCurveId));
  }
  r = K().resolve(edgeOrCurveId, Kind::Edge, p);
  if (r != Status::Ok) {
    return fail(r, "smw_edge_to_curve: id " +
                       std::to_string(edgeOrCurveId) +
                       " is not an edge or curve");
  }
  SmEdge* e = static_cast<SmEdge*>(p);
  SmCurve* c = e->GetCurve();
  if (c == nullptr) {
    return fail(Status::ErrKernel, "smw_edge_to_curve: edge has no curve");
  }
  const Slot* s = K().find(edgeOrCurveId);
  const Id owner = s != nullptr ? s->owner : 0;
  const uint32_t index = s != nullptr ? s->index : 0;
  const uint32_t gen = s != nullptr ? s->topoGen : 0;
  *outCurveId = K().findOrCreate(Kind::Curve, c, owner, index, gen);
  SMW_END
}

// --- value-semantics solid operations ----------------------------------------
//
// Each of these leaves the caller's solid untouched and returns a new id
// (decision D3). The kernel-mutating ones run on an arena-owned copy held by
// a BatchScope; on success `scope.take` hands the copy to the caller, and on
// any failure the scope releases it. None of them bump the original's
// generation because the original did not change (I4 fires only on ops that
// rewrite the owner).

// Fillet the given edges of a copy. Edge ids must be Edge slots of this
// solid (owner check) and not stale (I3 through resolve). The kernel's
// SmApiBrepCopy preserves GetEdges order, so each slot's captured index
// selects the same edge in the copy.
int32_t smw_fillet_edges(uint32_t solidId, const uint32_t* edgeIds,
                         uint32_t n, double radius, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (edgeIds == nullptr || n == 0) {
    return fail(Status::ErrBadArg, "smw_fillet_edges: need >= 1 edge id");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_fillet_edges: not a live solid id " +
                       std::to_string(solidId));
  }
  // Validate the whole selection before copying, so a bad id cannot leave a
  // half-filleted copy behind.
  std::vector<const Slot*> edgeSlots;
  edgeSlots.reserve(n);
  for (uint32_t i = 0; i < n; i++) {
    void* ep = nullptr;
    Status er = K().resolve(edgeIds[i], Kind::Edge, ep);
    if (er != Status::Ok) {
      return fail(er, "smw_fillet_edges: not a live edge id " +
                          std::to_string(edgeIds[i]));
    }
    const Slot* s = K().find(edgeIds[i]);
    if (s == nullptr || s->owner != solidId) {
      return fail(Status::ErrBadArg,
                  "smw_fillet_edges: edge id " +
                      std::to_string(edgeIds[i]) +
                      " belongs to another solid");
    }
    edgeSlots.push_back(s);
  }
  BatchScope scope;
  SmBrep* copy = nullptr;
  Id copyId = 0;
  r = copySolid(static_cast<const SmBrep*>(p), "SmApiBrepCopy(fillet)", copy,
                copyId, scope);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmTArray<SmEdge*> copyEdges;
  long st = SmApiGetEdges(copy, copyEdges);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiGetEdges(copy) failed", st);
  }
  SmTArray<SmEdge*> sel;
  for (const Slot* s : edgeSlots) {
    if (s->index >= copyEdges.GetSize()) {
      return fail(Status::ErrInternal, "fillet: copy edge index out of range");
    }
    sel.Add(copyEdges[s->index]);
  }
  // Circular cross-section, G1, default thumbweight -- the exact call the
  // legacy adapter made (L1 fillet -> SmApiFilletEdgesEx).
  st = SmApiFilletEdges(copy, sel, radius, 1, 1, 1.0);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiFilletEdges failed", st);
  }
  scope.take(copyId);
  *outId = copyId;
  SMW_END
}

// Chamfer every edge of a copy. The kernel chamfer API has no per-edge
// selection (SmApiFillets.h:24) and L1's chamfer ignored its edge list too,
// so the facade does not take one. `width` is measured across the chamfer
// face, not as a setback along each face.
int32_t smw_chamfer_edges(uint32_t solidId, double width, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_chamfer_edges: not a live solid id " +
                       std::to_string(solidId));
  }
  BatchScope scope;
  SmBrep* copy = nullptr;
  Id copyId = 0;
  r = copySolid(static_cast<const SmBrep*>(p), "SmApiBrepCopy(chamfer)", copy,
                copyId, scope);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  long st = SmApiChamferFillet(copy, width);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiChamferFillet failed", st);
  }
  scope.take(copyId);
  *outId = copyId;
  SMW_END
}

// Heal a copy (SmApiHealBrep): repairs slivers, tiny edges and face
// orientation problems introduced by imports or upstream ops.
int32_t smw_heal_solid(uint32_t solidId, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_heal_solid: not a live solid id " +
                       std::to_string(solidId));
  }
  BatchScope scope;
  SmBrep* copy = nullptr;
  Id copyId = 0;
  r = copySolid(static_cast<const SmBrep*>(p), "SmApiBrepCopy(heal)", copy,
                copyId, scope);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  long st = SmApiHealBrep(copy);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiHealBrep failed", st);
  }
  scope.take(copyId);
  *outId = copyId;
  SMW_END
}

// Cut a copy with a plane, keeping the negative half-space (the side the
// normal points away from). SmApiCut itself only deletes the positive-side
// faces -- SmBrepCutting::DoCut never builds the cap face its own header
// promises, so plane-cutting a solid leaves a 5-face open shell with volume
// 0. Same discovery and same fix as L1's splitByPlane
// (smlibKernel.ts:1150): build a half-space box whose face lies ON the
// cutting plane and boolean-subtract it; the difference closes the cut face
// automatically. The box is anchored at the projection of the solid's bbox
// center onto the plane and sized 3x the largest extent, which provably
// covers every removed point for any plane that intersects the solid; a
// plane farther away leaves the copy unchanged (documented no-intersection
// behavior, matching SmApiCut).
int32_t smw_cut_plane(uint32_t solidId, double px, double py, double pz,
                      double nx, double ny, double nz, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  const double nl = std::sqrt(nx * nx + ny * ny + nz * nz);
  if (!(nl > 0.0) || !std::isfinite(nl)) {
    return fail(Status::ErrBadArg, "smw_cut_plane: plane normal is zero");
  }
  const double ux = nx / nl;
  const double uy = ny / nl;
  const double uz = nz / nl;
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_cut_plane: not a live solid id " +
                       std::to_string(solidId));
  }

  // Loose bbox is fine: it only feeds the conservative box sizing.
  SmPoint3d mn, mx;
  long bst = SmApiBrepBoundingBox(static_cast<const SmBrep*>(p), 0, mn, mx);
  if (bst != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiBrepBoundingBox failed", bst);
  }
  const double ccx = 0.5 * (mn.x + mx.x);
  const double ccy = 0.5 * (mn.y + mx.y);
  const double ccz = 0.5 * (mn.z + mx.z);
  double size = mx.x - mn.x;
  if (mx.y - mn.y > size) size = mx.y - mn.y;
  if (mx.z - mn.z > size) size = mx.z - mn.z;
  const double half = 3.0 * size;

  // Anchor: projection of the bbox center onto the plane. Every solid point
  // stays within half of it (half = 3 * max extent vs a bbox half-diagonal
  // of at most ~0.87 * max extent), so the box cannot miss removed material.
  const double wc = (ccx - px) * ux + (ccy - py) * uy + (ccz - pz) * uz;
  const double ax = ccx - wc * ux;
  const double ay = ccy - wc * uy;
  const double az = ccz - wc * uz;

  // Corner pre-check on the loose bbox. Solid entirely on the negative side:
  // nothing to remove, the copy is the answer. Entirely on the positive
  // side: the cut would annihilate the solid -- refuse rather than return an
  // empty body. Only straddling planes reach the boolean.
  //
  // The comparison is tolerant on purpose. This bbox is SMLib's *loose* one and
  // carries ~2e-5 absolute slop (a 10x20x30 box reports z=[-15.00002,15.00002]),
  // so an exact `w >= 0` splits a plane that merely touches a face into the
  // "straddling" branch. The boolean then runs against a half-space box
  // *coplanar* with that face and yields a brep with degenerate faces --
  // tessellation later fails with `ConvertToPolyBrep failed`, which reads as a
  // mesher bug but originates here. Tangency must be a no-op copy instead.
  const double tol = 5e-6 * (size > 0.0 ? size : 1.0);
  bool allNeg = true;
  bool allPos = true;
  for (int i = 0; i < 8; ++i) {
    const double qx = (i & 1) ? mx.x : mn.x;
    const double qy = (i & 2) ? mx.y : mn.y;
    const double qz = (i & 4) ? mx.z : mn.z;
    const double w = (qx - px) * ux + (qy - py) * uy + (qz - pz) * uz;
    if (w > tol) allNeg = false;
    if (w < -tol) allPos = false;
  }
  BatchScope scope;
  SmBrep* copy = nullptr;
  Id copyId = 0;
  r = copySolid(static_cast<const SmBrep*>(p), "SmApiBrepCopy(cut)", copy,
                copyId, scope);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  if (allNeg) {
    // Plane misses on the keep side: unchanged copy (SmApiCut's documented
    // no-intersection behavior).
    scope.take(copyId);
    *outId = copyId;
    return static_cast<int32_t>(Status::Ok);
  }
  if (allPos) {
    return fail(Status::ErrBadArg,
                "smw_cut_plane: plane does not intersect the solid");
  }

  // Rodrigues rotation taking local +Z onto the unit normal, row-major 3x4
  // with the anchor as translation (the smw_transform_matrix convention).
  double rot[9];
  if (uz > 1.0 - 1e-12) {
    rot[0] = 1.0; rot[1] = 0.0; rot[2] = 0.0;
    rot[3] = 0.0; rot[4] = 1.0; rot[5] = 0.0;
    rot[6] = 0.0; rot[7] = 0.0; rot[8] = 1.0;
  } else if (uz < -1.0 + 1e-12) {
    rot[0] = 1.0;  rot[1] = 0.0;  rot[2] = 0.0;
    rot[3] = 0.0;  rot[4] = -1.0; rot[5] = 0.0;
    rot[6] = 0.0;  rot[7] = 0.0;  rot[8] = -1.0;
  } else {
    // axis = zAxis x n = (-uy, ux, 0), |axis| = sin(angle), cos = uz.
    const double sinA = std::sqrt(uy * uy + ux * ux);
    const double cosA = uz;
    const double kx = -uy / sinA;
    const double ky = ux / sinA;
    const double K[3][3] = {{0.0, 0.0, ky}, {0.0, 0.0, -kx}, {-ky, kx, 0.0}};
    double KK[3][3];
    for (int i = 0; i < 3; ++i) {
      for (int j = 0; j < 3; ++j) {
        double kk = 0.0;
        for (int l = 0; l < 3; ++l) kk += K[i][l] * K[l][j];
        KK[i][j] = kk;
      }
    }
    for (int i = 0; i < 3; ++i) {
      for (int j = 0; j < 3; ++j) {
        rot[i * 3 + j] = (i == j ? 1.0 : 0.0) + sinA * K[i][j] +
                         (1.0 - cosA) * KK[i][j];
      }
    }
  }
  const double m[12] = {rot[0], rot[1], rot[2], ax,
                        rot[3], rot[4], rot[5], ay,
                        rot[6], rot[7], rot[8], az};

  // Half-space box covering the positive side (the material to remove):
  // local z in [0, half]; its z == 0 face coincides with the cutting plane.
  SmVector3d origin(-half, -half, 0.0);
  SmBrep* box = nullptr;
  long cst = SmApiCreateBox(origin, 2.0 * half, 2.0 * half, half, box);
  if (cst != kSmSuccess || box == nullptr) {
    delete box;
    return fail(Status::ErrKernel, "SmApiCreateBox(cut half-space) failed",
                cst);
  }
  double m4[16];
  m4[0] = m[0];   m4[1] = m[4];   m4[2] = m[8];    m4[3] = 0.0;
  m4[4] = m[1];   m4[5] = m[5];   m4[6] = m[9];    m4[7] = 0.0;
  m4[8] = m[2];   m4[9] = m[6];   m4[10] = m[10];  m4[11] = 0.0;
  m4[12] = m[3];  m4[13] = m[7];  m4[14] = m[11];  m4[15] = 1.0;
  long tst = box->Transform(reinterpret_cast<const double(*)[4]>(m4), TRUE);
  if (tst != kSmSuccess) {
    delete box;
    return fail(Status::ErrKernel, "half-space box transform failed", tst);
  }
  Id boxId = K().store(Kind::Solid, box);
  scope.adopt(boxId);

  // copy - box keeps the negative half-space and closes the cut face.
  SmBrep* result = nullptr;
  long dst = SmApiBooleanDifference(copy, box, result);
  if (dst != kSmSuccess || result == nullptr) {
    return fail(Status::ErrKernel, "SmApiBooleanDifference(cut) failed", dst);
  }
  // Boolean success contract: result aliases copy and the kernel has already
  // deleted box. Keep the copy slot as the returned solid and drop the box
  // slot so a later release can never double-free it.
  scope.take(boxId);
  K().detach(boxId);
  scope.take(copyId);
  *outId = copyId;
  SMW_END
}

// Section curves of a solid with a plane, two-call protocol like
// smw_get_edges: pass outCurveIds = nullptr to learn the count in *outCount
// (the kernel-owned curves are deleted again), then call with a buffer of
// that size to receive them as owned Curve slots. A plane that misses the
// solid is Ok with *outCount = 0, not an error.
int32_t smw_section_plane(uint32_t solidId, double px, double py, double pz,
                          double nx, double ny, double nz,
                          uint32_t* outCurveIds, uint32_t capacity,
                          uint32_t* outCount) {
  SMW_BEGIN
  if (outCount == nullptr) return fail(Status::ErrNullOut, "outCount is null");
  if (nx == 0.0 && ny == 0.0 && nz == 0.0) {
    return fail(Status::ErrBadArg, "smw_section_plane: plane normal is zero");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_section_plane: not a live solid id " +
                       std::to_string(solidId));
  }
  SmVector3d pt(px, py, pz);
  SmVector3d n(nx, ny, nz);
  SmTArray<SmCurve*> curves;
  long st = SmApiIntersectBrepWithPlane(static_cast<SmBrep*>(p), pt, n,
                                        curves);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiIntersectBrepWithPlane failed", st);
  }
  const uint32_t nCurves = static_cast<uint32_t>(curves.GetSize());
  *outCount = nCurves;
  if (outCurveIds == nullptr) {
    for (ULONG i = 0; i < curves.GetSize(); ++i) delete curves[i];
    return static_cast<int32_t>(Status::Ok);  // size query
  }
  if (nCurves > capacity) {
    for (ULONG i = 0; i < curves.GetSize(); ++i) delete curves[i];
    return fail(Status::ErrBadArg, "section curve buffer too small");
  }
  for (uint32_t i = 0; i < nCurves; i++) {
    outCurveIds[i] = K().store(Kind::Curve, curves[i]);
  }
  SMW_END
}

// Hollow a solid into a thin-walled shell of `thickness` by removing
// `faceIds` (the openings). The offset passed to the kernel is
// -thickness: SMLib's SetInset sign convention (dDist < 0 = inward thin
// wall, probe-verified 2026-10-27 and matching L1 shell). The result is a
// new solid; the input is unchanged (SmApiShellBrepFull is a pure producer).
// NOTE: shell output can carry inner faces without Reversed marks -- L1
// runs a best-effort unify-normals afterwards and callers that read
// surface normals should do the same (facade stays pure on purpose).
int32_t smw_shell(uint32_t solidId, double thickness, const uint32_t* faceIds,
                  uint32_t n, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (n > 0 && faceIds == nullptr) {
    return fail(Status::ErrBadArg, "smw_shell: faceIds is null");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_shell: not a live solid id " +
                       std::to_string(solidId));
  }
  SmTArray<const SmFace*> faces;
  for (uint32_t i = 0; i < n; i++) {
    void* fp = nullptr;
    Status fr = K().resolve(faceIds[i], Kind::Face, fp);
    if (fr != Status::Ok) {
      return fail(fr, "smw_shell: not a live face id " +
                          std::to_string(faceIds[i]));
    }
    const Slot* s = K().find(faceIds[i]);
    if (s == nullptr || s->owner != solidId) {
      return fail(Status::ErrBadArg,
                  "smw_shell: face id " + std::to_string(faceIds[i]) +
                      " belongs to another solid");
    }
    faces.Add(static_cast<const SmFace*>(fp));
  }
  SmBrep* result = nullptr;
  long st = SmApiShellBrepFull(static_cast<const SmBrep*>(p), -thickness,
                               FALSE, TRUE, TRUE, faces, result);
  if (st != kSmSuccess || result == nullptr) {
    if (result != nullptr) delete result;
    return fail(Status::ErrKernel, "SmApiShellBrepFull failed", st);
  }
  *outId = K().store(Kind::Solid, result);
  SMW_END
}

// Deep copy (SmApiBrepCopy preserves geometry types, analytic recognition
// disabled). Value semantics: both ids stay independently releasable.
int32_t smw_brep_copy(uint32_t solidId, uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_brep_copy: not a live solid id " +
                       std::to_string(solidId));
  }
  SmBrep* copy = nullptr;
  long st = SmApiBrepCopy(static_cast<const SmBrep*>(p), copy);
  if (st != kSmSuccess || copy == nullptr) {
    if (copy != nullptr) delete copy;
    return fail(Status::ErrKernel, "SmApiBrepCopy failed", st);
  }
  *outId = K().store(Kind::Solid, copy);
  SMW_END
}

// --- in-place mutators -------------------------------------------------------

// Flip face orientations until the shell is consistently oriented, starting
// from face 0 of the solid (auto-picked; L1's fixFaceOrientations used the
// same first-face seed). samples == 0 selects the L1 default of 16 ray
// classifications per face. No bump: SmFace pointers and ordering survive
// orientation flips, so previously captured slots stay valid.
int32_t smw_unify_normals(uint32_t solidId, uint32_t samples) {
  SMW_BEGIN
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_unify_normals: not a live solid id " +
                       std::to_string(solidId));
  }
  SmBrep* brep = static_cast<SmBrep*>(p);
  SmTArray<SmFace*> faces;
  long st = SmApiGetFaces(brep, faces);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiGetFaces failed", st);
  }
  if (faces.GetSize() == 0) {
    return fail(Status::ErrBadArg, "smw_unify_normals: solid has no faces");
  }
  if (samples == 0) samples = 16;
  SmTArray<SmFace*> flipped;
  st = SmApiUnifyNormals(brep, faces[0], samples, flipped);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiUnifyNormals failed", st);
  }
  SMW_END
}

// Stitch open edges of the solid into closed topology in place. Rewrites the
// owner's edge structure, so the owner's generation is bumped on success
// (I4): previously captured sub-shapes become ErrStaleSubshape instead of
// dangling. outSolidFlag reports whether the result is a manifold solid;
// outStitched / outVGap / outEGap are optional diagnostics.
int32_t smw_stitch_solid(uint32_t solidId, uint32_t* outSolidFlag,
                         uint32_t* outStitched, double* outVGap,
                         double* outEGap) {
  SMW_BEGIN
  if (outSolidFlag == nullptr) {
    return fail(Status::ErrNullOut, "outSolidFlag is null");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_stitch_solid: not a live solid id " +
                       std::to_string(solidId));
  }
  SmBoolean producesSolid = FALSE;
  ULONG stitched = 0;
  double vGap = 0.0;
  double eGap = 0.0;
  long st = SmApiStitchIntoSolid(static_cast<SmBrep*>(p), producesSolid,
                                 stitched, vGap, eGap);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiStitchIntoSolid failed", st);
  }
  *outSolidFlag = (producesSolid == TRUE) ? 1u : 0u;
  if (outStitched != nullptr) *outStitched = static_cast<uint32_t>(stitched);
  if (outVGap != nullptr) *outVGap = vGap;
  if (outEGap != nullptr) *outEGap = eGap;
  K().bumpTopology(solidId);
  SMW_END
}

// --- curve / edge evaluators -------------------------------------------------
//
// Every evaluator accepts an Edge slot or a Curve slot; edge slots evaluate
// over the edge's trimmed interval, curve slots over the curve's natural
// interval (resolveEdgeOrCurve).

// Curve kind: 0=line 1=circle 2=ellipse 3=bspline 4=hyperbola 5=parabola
// 6=other 7=offset. Codes 0-3 and 6 keep their original meaning; 4/5/7 are
// appended for SMLib's analytic conic and offset curve classes.
// Inheritance order: SmCircle -> SmEllipse -> SmBSplineCurve, and
// SmHyperbola / SmParabola -> SmBSplineCurve, so subclasses come first.
int32_t smw_curve_type(uint32_t edgeOrCurveId, uint32_t* outType) {
  SMW_BEGIN
  if (outType == nullptr) return fail(Status::ErrNullOut, "outType is null");
  SmCurve* c = nullptr;
  Status r = resolveCurveLike(edgeOrCurveId, "smw_curve_type", c);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  uint32_t code = 6;
  if (dynamic_cast<SmLine*>(c) != nullptr) code = 0;
  else if (dynamic_cast<SmCircle*>(c) != nullptr) code = 1;
  else if (dynamic_cast<SmEllipse*>(c) != nullptr) code = 2;
  else if (dynamic_cast<SmHyperbola*>(c) != nullptr) code = 4;
  else if (dynamic_cast<SmParabola*>(c) != nullptr) code = 5;
  else if (dynamic_cast<SmOffsetCurve*>(c) != nullptr) code = 7;
  else if (dynamic_cast<SmBSplineCurve*>(c) != nullptr) code = 3;
  *outType = code;
  SMW_END
}

// Arc length over the resolved interval (absolute accuracy 1e-6, the
// legacy bridge's CurveLengthEx choice).
int32_t smw_curve_length(uint32_t edgeOrCurveId, double* outLength) {
  SMW_BEGIN
  if (outLength == nullptr) {
    return fail(Status::ErrNullOut, "outLength is null");
  }
  SmExtent1d ivl(0.0, 0.0);
  SmCurve* c = nullptr;
  Status r = resolveEdgeOrCurve(edgeOrCurveId, "smw_curve_length", c, ivl);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  double len = 0.0;
  long st = c->Length(ivl, 1.0e-6, len);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmCurve::Length failed", st);
  }
  *outLength = len;
  SMW_END
}

int32_t smw_curve_point_at_param(uint32_t edgeOrCurveId, double t,
                                 double* out3) {
  SMW_BEGIN
  if (out3 == nullptr) return fail(Status::ErrNullOut, "out3 is null");
  SmCurve* c = nullptr;
  Status r = resolveCurveLike(edgeOrCurveId, "smw_curve_point_at_param", c);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmPoint3d pt;
  long st = c->EvaluatePoint(t, pt);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmCurve::EvaluatePoint failed", st);
  }
  out3[0] = pt.x;
  out3[1] = pt.y;
  out3[2] = pt.z;
  SMW_END
}

// First derivative at t, exact values (not the tol-sized replacement the
// kernel substitutes for zero tangents when bNonZeroTangents=TRUE).
int32_t smw_curve_tangent(uint32_t edgeOrCurveId, double t, double* out3) {
  SMW_BEGIN
  if (out3 == nullptr) return fail(Status::ErrNullOut, "out3 is null");
  SmCurve* c = nullptr;
  Status r = resolveCurveLike(edgeOrCurveId, "smw_curve_tangent", c);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  SmVector3d derivs[2];
  long st = c->Evaluate(t, 1, FALSE, derivs, FALSE);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmCurve::Evaluate failed", st);
  }
  out3[0] = derivs[1].x;
  out3[1] = derivs[1].y;
  out3[2] = derivs[1].z;
  SMW_END
}

// 1 when the curve's endpoints coincide within tolerance over the resolved
// interval.
int32_t smw_curve_is_closed(uint32_t edgeOrCurveId, uint32_t* outFlag) {
  SMW_BEGIN
  if (outFlag == nullptr) return fail(Status::ErrNullOut, "outFlag is null");
  SmExtent1d ivl(0.0, 0.0);
  SmCurve* c = nullptr;
  Status r = resolveEdgeOrCurve(edgeOrCurveId, "smw_curve_is_closed", c, ivl);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  const SmBoolean closed = c->IsClosed(ivl, 0.0);
  *outFlag = (closed == TRUE) ? 1u : 0u;
  SMW_END
}

// Parameter interval of the resolved edge/curve: {min, max}.
int32_t smw_curve_parameters(uint32_t edgeOrCurveId, double* out2) {
  SMW_BEGIN
  if (out2 == nullptr) return fail(Status::ErrNullOut, "out2 is null");
  SmExtent1d ivl(0.0, 0.0);
  SmCurve* c = nullptr;
  Status r =
      resolveEdgeOrCurve(edgeOrCurveId, "smw_curve_parameters", c, ivl);
  if (r != Status::Ok) return static_cast<int32_t>(r);
  out2[0] = ivl.GetMin();
  out2[1] = ivl.GetMax();
  SMW_END
}

// Edge endpoints as f64[6] = {x0,y0,z0, x1,y1,z1}. An edge without a start
// or end vertex (periodic seam) reports zeros for the missing end, matching
// the legacy SmApiEdgeVerticesEx.
int32_t smw_edge_vertices(uint32_t edgeId, double* out6) {
  SMW_BEGIN
  if (out6 == nullptr) return fail(Status::ErrNullOut, "out6 is null");
  void* p = nullptr;
  Status r = K().resolve(edgeId, Kind::Edge, p);
  if (r != Status::Ok) {
    return fail(r, "smw_edge_vertices: not a live edge id " +
                       std::to_string(edgeId));
  }
  SmEdge* e = static_cast<SmEdge*>(p);
  SmPoint3d p0(0.0, 0.0, 0.0);
  SmPoint3d p1(0.0, 0.0, 0.0);
  SmVertex* v0 = e->GetStartVertex();
  SmVertex* v1 = e->GetEndVertex();
  if (v0 != nullptr) {
    long st = SmApiVertexGetPoint(v0, p0);
    if (st != kSmSuccess) {
      return fail(Status::ErrKernel, "SmApiVertexGetPoint(start) failed", st);
    }
  }
  if (v1 != nullptr) {
    long st = SmApiVertexGetPoint(v1, p1);
    if (st != kSmSuccess) {
      return fail(Status::ErrKernel, "SmApiVertexGetPoint(end) failed", st);
    }
  }
  out6[0] = p0.x;
  out6[1] = p0.y;
  out6[2] = p0.z;
  out6[3] = p1.x;
  out6[4] = p1.y;
  out6[5] = p1.z;
  SMW_END
}

// Edge bounding box, out6 = [minX, minY, minZ, maxX, maxY, maxZ].
// tight == 0 is the fast loose box; tight != 0 is the exact routine.
int32_t smw_edge_bbox(uint32_t edgeId, int32_t tight, double* out6) {
  SMW_BEGIN
  if (out6 == nullptr) return fail(Status::ErrNullOut, "out6 is null");
  void* p = nullptr;
  Status r = K().resolve(edgeId, Kind::Edge, p);
  if (r != Status::Ok) {
    return fail(r, "smw_edge_bbox: not a live edge id " +
                       std::to_string(edgeId));
  }
  SmPoint3d mn, mx;
  long st = SmApiEdgeBoundingBox(static_cast<const SmEdge*>(p),
                                 tight ? 1 : 0, mn, mx);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiEdgeBoundingBox failed", st);
  }
  out6[0] = mn.x;
  out6[1] = mn.y;
  out6[2] = mn.z;
  out6[3] = mx.x;
  out6[4] = mx.y;
  out6[5] = mx.z;
  SMW_END
}

// --- face / surface evaluators -----------------------------------------------

// UV domain of the face's surface: {umin, umax, vmin, vmax} (the STEP
// domain, which is the natural domain unless a surface overrides it).
int32_t smw_face_uv_bounds(uint32_t faceId, double* out4) {
  SMW_BEGIN
  if (out4 == nullptr) return fail(Status::ErrNullOut, "out4 is null");
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_face_uv_bounds: not a live face id " +
                       std::to_string(faceId));
  }
  SmSurface* s = static_cast<SmFace*>(p)->GetSurface();
  if (s == nullptr) {
    return fail(Status::ErrKernel, "face has no surface");
  }
  SmExtent2d d = s->GetSTEPUVDomain();
  SmPoint2d mn = d.GetMin();
  SmPoint2d mx = d.GetMax();
  out4[0] = mn.x;
  out4[1] = mx.x;
  out4[2] = mn.y;
  out4[3] = mx.y;
  SMW_END
}

// Area and area centroid of one face: out4 = {area, cx, cy, cz}. acc is the
// relative integration accuracy, clamped by the kernel to [1e-4, 1e-1].
int32_t smw_face_centroid(uint32_t faceId, double acc, double* out4) {
  SMW_BEGIN
  if (out4 == nullptr) return fail(Status::ErrNullOut, "out4 is null");
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_face_centroid: not a live face id " +
                       std::to_string(faceId));
  }
  double area = 0.0;
  SmPoint3d centroid;
  long st = SmApiFaceComputeCentroid(static_cast<const SmFace*>(p), acc,
                                     area, centroid);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiFaceComputeCentroid failed", st);
  }
  out4[0] = area;
  out4[1] = centroid.x;
  out4[2] = centroid.y;
  out4[3] = centroid.z;
  SMW_END
}

// Surface kind of the face's surface: 0=plane 1=cylinder 2=cone 3=sphere
// 4=torus 5=bspline 6=other 7=revolution 8=extrusion 9=offset. Codes 0-6 keep
// their original meaning; 7-9 are appended for SMLib's analytic surface classes.
// Order matters: SmCylinder derives from SmCone and SmPlane derives from
// SmBSplineSurface, so specific tests come before base classes. SMLib models
// cylinders as SmCone with semi-angle 0 (IsCylinder() is true), which must map
// to 1 (cylinder) before the general SmCone branch returns 2.
int32_t smw_surface_type(uint32_t faceId, uint32_t* outType) {
  SMW_BEGIN
  if (outType == nullptr) return fail(Status::ErrNullOut, "outType is null");
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_surface_type: not a live face id " +
                       std::to_string(faceId));
  }
  SmSurface* s = static_cast<SmFace*>(p)->GetSurface();
  if (s == nullptr) {
    return fail(Status::ErrKernel, "face has no surface");
  }
  uint32_t code = 6;
  if (dynamic_cast<SmPlane*>(s) != nullptr) code = 0;
  else if (dynamic_cast<SmCylinder*>(s) != nullptr) code = 1;
  else if (dynamic_cast<SmCone*>(s) != nullptr) {
    code = static_cast<SmCone*>(s)->IsCylinder() ? 1u : 2u;
  }
  else if (dynamic_cast<SmSphere*>(s) != nullptr) code = 3;
  else if (dynamic_cast<SmTorus*>(s) != nullptr) code = 4;
  else if (dynamic_cast<SmSurfOfRevolution*>(s) != nullptr) code = 7;
  else if (dynamic_cast<SmSurfOfExtrusion*>(s) != nullptr) code = 8;
  else if (dynamic_cast<SmOffsetSurface*>(s) != nullptr) code = 9;
  else if (dynamic_cast<SmBSplineSurface*>(s) != nullptr) code = 5;
  *outType = code;
  SMW_END
}

// Point on the face's surface at (u, v).
int32_t smw_surface_point(uint32_t faceId, double u, double v, double* out3) {
  SMW_BEGIN
  if (out3 == nullptr) return fail(Status::ErrNullOut, "out3 is null");
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_surface_point: not a live face id " +
                       std::to_string(faceId));
  }
  SmSurface* s = static_cast<SmFace*>(p)->GetSurface();
  if (s == nullptr) {
    return fail(Status::ErrKernel, "face has no surface");
  }
  SmPoint2d uv(u, v);
  SmPoint3d pt;
  long st = s->EvaluatePoint(uv, pt);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmSurface::EvaluatePoint failed", st);
  }
  out3[0] = pt.x;
  out3[1] = pt.y;
  out3[2] = pt.z;
  SMW_END
}

// Unit surface normal at (u, v). This is the SURFACE normal (cross of the
// u/v derivatives) and deliberately ignores the SmFace orientation flag --
// the same reading L1's surfaceNormal produced. Callers that need
// material-pointing normals on shells should run smw_unify_normals first.
int32_t smw_surface_normal(uint32_t faceId, double u, double v,
                           double* out3) {
  SMW_BEGIN
  if (out3 == nullptr) return fail(Status::ErrNullOut, "out3 is null");
  void* p = nullptr;
  Status r = K().resolve(faceId, Kind::Face, p);
  if (r != Status::Ok) {
    return fail(r, "smw_surface_normal: not a live face id " +
                       std::to_string(faceId));
  }
  SmSurface* s = static_cast<SmFace*>(p)->GetSurface();
  if (s == nullptr) {
    return fail(Status::ErrKernel, "face has no surface");
  }
  SmPoint2d uv(u, v);
  SmVector3d nrm;
  long st = s->EvaluateNormal(uv, FALSE, FALSE, nrm);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmSurface::EvaluateNormal failed", st);
  }
  out3[0] = nrm.x;
  out3[1] = nrm.y;
  out3[2] = nrm.z;
  SMW_END
}

// --- solid queries -----------------------------------------------------------

// Total surface area over every face. Works on open shells too (unlike mass
// properties). acc is clamped by the kernel to its accuracy envelope.
int32_t smw_brep_area(uint32_t solidId, double acc, double* outArea) {
  SMW_BEGIN
  if (outArea == nullptr) return fail(Status::ErrNullOut, "outArea is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_brep_area: not a live solid id " +
                       std::to_string(solidId));
  }
  double area = 0.0;
  long st = SmApiBrepComputeArea(static_cast<SmBrep*>(p), acc, area);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiBrepComputeArea failed", st);
  }
  *outArea = area;
  SMW_END
}

// Whole-solid mass properties in one integration pass.
// out12 = { area, volume, mass, cx, cy, cz, Ixx, Iyy, Izz, Iyz, Izx, Ixy }
// Centroid is in world coordinates; moments/products are about the given
// origin (pass the centroid for centroidal inertia). acc is clamped to
// [1e-4, 1e-1]; density must be >= 1e-12 (kernel-validated).
int32_t smw_mass_properties(uint32_t solidId, double acc, double density,
                            double ox, double oy, double oz, double* out12) {
  SMW_BEGIN
  if (out12 == nullptr) return fail(Status::ErrNullOut, "out12 is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_mass_properties: not a live solid id " +
                       std::to_string(solidId));
  }
  SmPoint3d origin(ox, oy, oz);
  double area = 0.0;
  double volume = 0.0;
  double mass = 0.0;
  SmPoint3d centroid;
  SmVector3d moments;
  SmVector3d products;
  long st = SmApiBrepComputeMassProperties(
      static_cast<const SmBrep*>(p), acc, density, origin, area, volume,
      mass, centroid, moments, products);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiBrepComputeMassProperties failed",
                st);
  }
  out12[0] = area;
  out12[1] = volume;
  out12[2] = mass;
  out12[3] = centroid.x;
  out12[4] = centroid.y;
  out12[5] = centroid.z;
  out12[6] = moments.x;
  out12[7] = moments.y;
  out12[8] = moments.z;
  out12[9] = products.x;
  out12[10] = products.y;
  out12[11] = products.z;
  SMW_END
}

// 1 when the solid is a closed manifold solid.
int32_t smw_brep_is_manifold(uint32_t solidId, uint32_t* outFlag) {
  SMW_BEGIN
  if (outFlag == nullptr) return fail(Status::ErrNullOut, "outFlag is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_brep_is_manifold: not a live solid id " +
                       std::to_string(solidId));
  }
  SmBoolean isManifold = FALSE;
  long st = SmApiBrepIsManifoldSolid(static_cast<const SmBrep*>(p),
                                     isManifold);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiBrepIsManifoldSolid failed", st);
  }
  *outFlag = (isManifold == TRUE) ? 1u : 0u;
  SMW_END
}

}  // extern "C"
