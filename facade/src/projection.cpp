// 2D hidden-line projection (P2): exported as smw_project_hlr and decoded through
// the smw_proj_* family. The SMLib SmHCR object produces trimmed 3D curves in
// original model orientation; this file converts each curve into a pure value
// ProjCurve (2D view-plane coordinates) so nothing points into SmHCR after its
// destructor runs.
#include "smw_internal.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

#include "SmApiGeneral.h"
#include "SmAxis2Placement.h"
#include "SmBrep.h"
#include "SmBSplineCurve.h"
#include "SmCircle.h"
#include "SmCurve.h"
#include "SmEllipse.h"
#include "SmHCR.h"
#include "SmHyperbola.h"
#include "SmLine.h"
#include "SmOffsetCurve.h"
#include "SmParabola.h"
#include "SmTArray.h"
#include "SmVector3d.h"

using namespace smw;

namespace {

constexpr double kPi = 3.14159265358979323846;

struct ViewFrame {
  double p0[3];
  double u[3];
  double v[3];
  double d[3];
};

inline double dot3(const double* a, const double* b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

inline void makeVec(const double* u, const double* d, double* out) {
  double cx = d[1] * u[2] - d[2] * u[1];
  double cy = d[2] * u[0] - d[0] * u[2];
  double cz = d[0] * u[1] - d[1] * u[0];
  double n = std::sqrt(cx * cx + cy * cy + cz * cz);
  if (n < 1e-30) n = 1.0;
  out[0] = cx / n; out[1] = cy / n; out[2] = cz / n;
}

inline void projPoint(const ViewFrame& f, const SmPoint3d& p, double* out2) {
  double r[3] = {p.x - f.p0[0], p.y - f.p0[1], p.z - f.p0[2]};
  out2[0] = dot3(r, f.u);
  out2[1] = dot3(r, f.v);
}

inline void projDir(const ViewFrame& f, const SmVector3d& p, double* out2) {
  double r[3] = {p.x, p.y, p.z};
  out2[0] = dot3(r, f.u);
  out2[1] = dot3(r, f.v);
}

void pushLine(ProjCurve& c, double x0, double y0, double x1, double y1) {
  c.kind = 0;
  c.d[0] = x0; c.d[1] = y0; c.d[2] = x1; c.d[3] = y1;
}

bool evaluateAt(SmCurve* curve, double t, SmPoint3d& pt) {
  return curve->EvaluatePoint(t, pt) == kSmSuccess;
}

// Analytic ellipse/circle projection via the 3D parametric frame
// P(theta) = C + r1 cos(theta) e1 + r2 sin(theta) e2.
// Projected P = C' + cos(theta) U + sin(theta) W; the SVD-like decomposition
// Q = [U W] = R(phi) diag(a,b) R(delta) yields center, major axis angle and
// the parameter shift delta (see plan §7.3).
bool emitEllipseLike(const ViewFrame& frame, SmCurve* curve, SmEllipse* ell,
                     ProjCurve& out) {
  SmAxis2Placement pos;
  double r1 = 0.0, r2 = 0.0;
  if (ell->GetCanonical(pos, r1, r2) != kSmSuccess) return false;
  if (r1 < r2) {
    // canonical X is the major axis; r1 is X radius. Keep as returned.
  }
  SmExtent1d ivl = curve->GetNaturalInterval();
  double t0 = ivl.GetMin();
  double t1 = ivl.GetMax();
  double a0 = 0.0, a1 = 0.0;
  if (curve->ConvertTFromNURBSToSTEP(t0, a0) != kSmSuccess) return false;
  if (curve->ConvertTFromNURBSToSTEP(t1, a1) != kSmSuccess) return false;

  SmPoint3d c3 = pos.GetOrigin();
  SmVector3d e1 = pos.GetXAxis();
  SmVector3d e2 = pos.GetYAxis();
  double c2[2], u[2], w[2];
  projPoint(frame, c3, c2);
  projDir(frame, e1, u);
  projDir(frame, e2, w);
  double U[2] = {r1 * u[0], r1 * u[1]};
  double W[2] = {r2 * w[0], r2 * w[1]};

  // Q = [U W]; decompose Q = R(phi) diag(a,b) R(delta).
  double q11 = U[0], q12 = W[0];
  double q21 = U[1], q22 = W[1];
  // eigen of Q Q^T gives phi and singular values.
  double m11 = q11 * q11 + q12 * q12;
  double m12 = q11 * q21 + q12 * q22;
  double m22 = q21 * q21 + q22 * q22;
  double phi = 0.5 * std::atan2(2.0 * m12, m11 - m22);
  double cp = std::cos(phi), sp = std::sin(phi);
  // M = R(-phi) Q.
  double M11 = cp * q11 + sp * q21;
  double M12 = cp * q12 + sp * q22;
  double M21 = -sp * q11 + cp * q21;
  double M22 = -sp * q12 + cp * q22;
  // M should equal diag(a,b) R(delta): M11=a cos d, M12=-a sin d,
  // M21=b sin d, M22=b cos d.
  double a = std::hypot(M11, M12);
  double b = std::hypot(M21, M22);
  double delta = std::atan2(-M12, M11);
  if (a < b) {
    // major axis should be the larger one; swap and rotate phi by 90 deg.
    std::swap(a, b);
    phi += kPi / 2.0;
    delta = std::atan2(M22, M21);  // recompute below via general formula
    // Recompute M with swapped axis: M = R(-phi) Q, delta = atan2(-M12, M11)
    double cp2 = std::cos(phi), sp2 = std::sin(phi);
    double m11b = cp2 * q11 + sp2 * q21;
    double m12b = cp2 * q12 + sp2 * q22;
    delta = std::atan2(-m12b, m11b);
  }

  double span = (a1 - a0) * kPi / 180.0;
  if (span < 0) {
    // Parameterization runs backwards; the geometric arc is the same set.
    span = -span;
    delta = -delta;  // best effort: keep endpoint mapping consistent
  }
  if (span <= 1e-14) span = 2.0 * kPi;

  if (b <= 1e-9 * std::max(1.0, a)) {
    // Edge-on: projects to a line segment; use exact endpoints.
    SmPoint3d p0, p1;
    if (!evaluateAt(curve, t0, p0) || !evaluateAt(curve, t1, p1)) return false;
    double s0[2], s1[2];
    projPoint(frame, p0, s0);
    projPoint(frame, p1, s1);
    pushLine(out, s0[0], s0[1], s1[0], s1[1]);
    return true;
  }

  if (std::fabs(a - b) <= 1e-9 * std::max(1.0, a)) {
    // Circle: P(theta) = C' + r * (cos(theta+delta+phi), sin(theta+delta+phi))
    double radius = 0.5 * (a + b);
    double angleShift = delta + phi;
    out.kind = 1;
    out.d[0] = c2[0]; out.d[1] = c2[1]; out.d[2] = radius;
    out.d[3] = a0 * kPi / 180.0 + angleShift;
    out.d[4] = out.d[3] + span;
    return true;
  }

  out.kind = 2;
  out.d[0] = c2[0]; out.d[1] = c2[1];
  out.d[2] = a; out.d[3] = b;
  out.d[4] = phi;
  out.d[5] = a0 * kPi / 180.0 + delta;
  out.d[6] = out.d[5] + span;
  return true;
}

// Project an SmBSplineCurve (or a conic falling back to its NURB form) by
// projecting Euclidean control points and keeping degree/knots/weights.
bool emitBSpline(const ViewFrame& frame, SmBSplineCurve* bs, ProjCurve& out) {
  ULONG dim = 0, deg = 0;
  SmTArray<SmPoint3d> cps;
  SmTArray<ULONG> mults;
  SmTArray<double> knots;
  SmTArray<double> weights;
  SmBSplineCurveForm form = SM_CF_UNSPECIFIED;
  SmKnotType kt = SM_KT_UNSPECIFIED;
  if (bs->GetCanonical(dim, deg, cps, form, mults, knots, kt, weights) !=
      kSmSuccess) {
    return false;
  }
  const ULONG nP = cps.GetSize();
  if (nP == 0) return false;
  SmExtent1d ivl = bs->GetNaturalInterval();
  out.kind = 4;
  out.degree = static_cast<uint32_t>(deg);
  out.rational = bs->IsRational() == TRUE ? 1u : 0u;
  out.periodic = bs->IsPeriodic(ivl) == TRUE ? 1u : 0u;
  out.nPoles = static_cast<uint32_t>(nP);
  out.nKnots = static_cast<uint32_t>(knots.GetSize());
  out.first = ivl.GetMin();
  out.last = ivl.GetMax();
  out.poles2.resize(nP * 2);
  for (ULONG i = 0; i < nP; ++i) {
    double p2[2];
    projPoint(frame, cps[i], p2);
    out.poles2[2 * i] = p2[0];
    out.poles2[2 * i + 1] = p2[1];
  }
  if (out.rational) {
    out.weights.resize(nP);
    for (ULONG i = 0; i < nP; ++i) {
      out.weights[i] = i < weights.GetSize() ? weights[i] : 1.0;
    }
  }
  out.knots.resize(knots.GetSize());
  out.mults.resize(mults.GetSize());
  for (ULONG i = 0; i < knots.GetSize(); ++i) {
    out.knots[i] = knots[i];
    out.mults[i] = static_cast<uint32_t>(i < mults.GetSize() ? mults[i] : 1);
  }
  return true;
}

bool emitOffset(const ViewFrame& frame, SmCurve* curve, ProjCurve& out) {
  // Offset curves are not analytic in the projection; sample the trimmed
  // interval into a degree-1 clamped polyline spline, preserving geometry to
  // within the sampling density. kind stays bspline (pure value model).
  SmExtent1d ivl = curve->GetNaturalInterval();
  const int n = 33;
  std::vector<double> xs;
  xs.reserve(n * 2);
  for (int i = 0; i < n; ++i) {
    double t = ivl.GetMin() + (ivl.GetMax() - ivl.GetMin()) * i / (n - 1);
    SmPoint3d p;
    if (!evaluateAt(curve, t, p)) return false;
    double p2[2];
    projPoint(frame, p, p2);
    xs.push_back(p2[0]);
    xs.push_back(p2[1]);
  }
  out.kind = 4;
  out.degree = 1;
  out.rational = 0;
  out.periodic = 0;
  out.nPoles = n;
  out.nKnots = n;
  out.first = 0.0;
  out.last = static_cast<double>(n - 1);
  out.poles2 = std::move(xs);
  out.knots.resize(n);
  out.mults.resize(n);
  for (int i = 0; i < n; ++i) {
    out.knots[i] = static_cast<double>(i);
    out.mults[i] = (i == 0 || i == n - 1) ? 2u : 1u;
  }
  return true;
}

bool convertCurve(const ViewFrame& frame, SmCurve* curve, ProjCurve& out) {
  SmExtent1d ivl = curve->GetNaturalInterval();
  double t0 = ivl.GetMin();
  double t1 = ivl.GetMax();
  double delta = t1 - t0;
  if (std::fabs(delta) <= 1e-15 && curve->IsClosed(ivl, 0.0) != TRUE) {
    return false;
  }

  if (dynamic_cast<SmLine*>(curve) != nullptr) {
    SmPoint3d p0, p1;
    if (!evaluateAt(curve, t0, p0) || !evaluateAt(curve, t1, p1)) return false;
    double s0[2], s1[2];
    projPoint(frame, p0, s0);
    projPoint(frame, p1, s1);
    if (std::hypot(s1[0] - s0[0], s1[1] - s0[1]) < 1e-9) return false;
    pushLine(out, s0[0], s0[1], s1[0], s1[1]);
    return true;
  }
  if (dynamic_cast<SmCircle*>(curve) != nullptr ||
      dynamic_cast<SmEllipse*>(curve) != nullptr) {
    SmEllipse* ell = static_cast<SmEllipse*>(curve);
    if (emitEllipseLike(frame, curve, ell, out)) return true;
    // fall through to NURBS projection if analytic conversion failed
    return emitBSpline(frame, static_cast<SmBSplineCurve*>(curve), out);
  }
  if (dynamic_cast<SmOffsetCurve*>(curve) != nullptr) {
    return emitOffset(frame, curve, out);
  }
  if (dynamic_cast<SmBSplineCurve*>(curve) != nullptr) {
    // Includes SmHyperbola / SmParabola: project their NURB form losslessly.
    if (emitBSpline(frame, static_cast<SmBSplineCurve*>(curve), out)) return true;
    return false;
  }
  // Unknown curve type: approximate by evaluating endpoints as a line.
  SmPoint3d p0, p1;
  if (!evaluateAt(curve, t0, p0) || !evaluateAt(curve, t1, p1)) return false;
  double s0[2], s1[2];
  projPoint(frame, p0, s0);
  projPoint(frame, p1, s1);
  if (std::hypot(s1[0] - s0[0], s1[1] - s0[1]) < 1e-9) return true;
  pushLine(out, s0[0], s0[1], s1[0], s1[1]);
  return true;
}

const ProjCurve* pick(const ProjectionData* data, uint32_t hidden, uint32_t idx) {
  const std::vector<ProjCurve>& v = hidden ? data->hidden : data->visible;
  if (idx >= v.size()) return nullptr;
  return &v[idx];
}

}  // namespace

namespace smw {

void disposeProjection(ProjectionData* d) { delete d; }

}  // namespace smw

extern "C" {

int32_t smw_project_hlr(uint32_t solidId, const double* origin3,
                        const double* viewDir3, const double* xAxis3,
                        double tol3d, double angTolRad, uint32_t flags,
                        uint32_t* outId) {
  SMW_BEGIN
  if (outId == nullptr) return fail(Status::ErrNullOut, "outId is null");
  if (origin3 == nullptr || viewDir3 == nullptr || xAxis3 == nullptr) {
    return fail(Status::ErrBadArg, "smw_project_hlr: null frame pointer");
  }
  if (!(tol3d > 0.0) || !(angTolRad > 0.0)) {
    return fail(Status::ErrBadArg, "smw_project_hlr: tolerance must be > 0");
  }
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_project_hlr: not a live solid id " +
                       std::to_string(solidId));
  }
  double dn = std::sqrt(dot3(viewDir3, viewDir3));
  if (!(dn > 1e-12)) {
    return fail(Status::ErrBadArg, "smw_project_hlr: zero view direction");
  }
  double d[3] = {viewDir3[0] / dn, viewDir3[1] / dn, viewDir3[2] / dn};
  double un = std::sqrt(dot3(xAxis3, xAxis3));
  if (!(un > 1e-12)) {
    return fail(Status::ErrBadArg, "smw_project_hlr: zero xAxis");
  }
  double u[3] = {xAxis3[0] / un, xAxis3[1] / un, xAxis3[2] / un};
  double ud = dot3(u, d);
  u[0] -= ud * d[0]; u[1] -= ud * d[1]; u[2] -= ud * d[2];
  double uo = std::sqrt(dot3(u, u));
  if (!(uo > 1e-12)) {
    return fail(Status::ErrBadArg, "smw_project_hlr: xAxis parallel to view");
  }
  u[0] /= uo; u[1] /= uo; u[2] /= uo;

  ViewFrame frame;
  for (int i = 0; i < 3; ++i) {
    frame.p0[i] = origin3[i];
    frame.u[i] = u[i];
    frame.d[i] = d[i];
  }
  makeVec(frame.u, frame.d, frame.v);

  SmContext* ctx = SmApiGetOrCreateContext();
  if (ctx == nullptr) {
    return fail(Status::ErrInternal, "SmApiGetOrCreateContext returned null");
  }
  SmVector3d vo(origin3[0], origin3[1], origin3[2]);
  SmVector3d vz(d[0], d[1], d[2]);
  SmVector3d vx(u[0], u[1], u[2]);
  SmAxis2Placement vt;
  if (vt.SetSTEPCanonical(vo, vz, vx) != kSmSuccess) {
    return fail(Status::ErrKernel, "SetSTEPCanonical failed");
  }
  SmAxis2Placement vinv;
  vt.Invert(vinv);

  ProjectionData* data = nullptr;
  try {
    SmHCR hcr(*ctx, static_cast<SmBrep*>(p), vinv, tol3d, angTolRad,
              (flags & 1u) ? TRUE : FALSE, (flags & 2u) ? TRUE : FALSE);
    long st = hcr.ComputeGlobalVisibility();
    if (st != kSmSuccess) {
      return fail(Status::ErrKernel, "SmHCR::ComputeGlobalVisibility failed", st);
    }
    data = new ProjectionData();
    SmTArray<SmCurve*> vis;
    SmTArray<SmCurve*> inv;
    hcr.GetInvisibleCurves(inv);
    hcr.GetVisibleCurves(vis);
    for (ULONG i = 0; i < vis.GetSize(); ++i) {
      ProjCurve c;
      if (convertCurve(frame, vis[i], c)) data->visible.push_back(std::move(c));
    }
    for (ULONG i = 0; i < inv.GetSize(); ++i) {
      ProjCurve c;
      if (convertCurve(frame, inv[i], c)) data->hidden.push_back(std::move(c));
    }
  } catch (...) {
    delete data;
    throw;
  }
  *outId = K().store(Kind::Projection, data);
  SMW_END
}

int32_t smw_proj_count(uint32_t resultId, uint32_t* outVisible,
                       uint32_t* outHidden) {
  SMW_BEGIN
  if (outVisible == nullptr || outHidden == nullptr) {
    return fail(Status::ErrNullOut, "smw_proj_count: null out");
  }
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) {
    return fail(r, "smw_proj_count: not a live projection id");
  }
  const ProjectionData* d = static_cast<const ProjectionData*>(p);
  *outVisible = static_cast<uint32_t>(d->visible.size());
  *outHidden = static_cast<uint32_t>(d->hidden.size());
  SMW_END
}

int32_t smw_proj_curve_type(uint32_t resultId, uint32_t hiddenFlag,
                            uint32_t index, uint32_t* outKind) {
  SMW_BEGIN
  if (outKind == nullptr) return fail(Status::ErrNullOut, "outKind is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_curve_type: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr) return fail(Status::ErrBadArg, "smw_proj_curve_type: index out of range");
  *outKind = c->kind;
  SMW_END
}

int32_t smw_proj_line(uint32_t resultId, uint32_t hiddenFlag, uint32_t index,
                      double* out4) {
  SMW_BEGIN
  if (out4 == nullptr) return fail(Status::ErrNullOut, "out4 is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_line: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 0) return fail(Status::ErrBadArg, "smw_proj_line: not a line");
  for (int i = 0; i < 4; ++i) out4[i] = c->d[i];
  SMW_END
}

int32_t smw_proj_circle(uint32_t resultId, uint32_t hiddenFlag, uint32_t index,
                        double* out5) {
  SMW_BEGIN
  if (out5 == nullptr) return fail(Status::ErrNullOut, "out5 is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_circle: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 1) return fail(Status::ErrBadArg, "smw_proj_circle: not a circle");
  for (int i = 0; i < 5; ++i) out5[i] = c->d[i];
  SMW_END
}

int32_t smw_proj_ellipse(uint32_t resultId, uint32_t hiddenFlag, uint32_t index,
                         double* out7) {
  SMW_BEGIN
  if (out7 == nullptr) return fail(Status::ErrNullOut, "out7 is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_ellipse: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 2) return fail(Status::ErrBadArg, "smw_proj_ellipse: not an ellipse");
  for (int i = 0; i < 7; ++i) out7[i] = c->d[i];
  SMW_END
}

int32_t smw_proj_conic(uint32_t resultId, uint32_t hiddenFlag, uint32_t index,
                       double* out7) {
  SMW_BEGIN
  if (out7 == nullptr) return fail(Status::ErrNullOut, "out7 is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_conic: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || (c->kind != 5 && c->kind != 6)) {
    return fail(Status::ErrBadArg, "smw_proj_conic: not a conic");
  }
  for (int i = 0; i < 7; ++i) out7[i] = i < 7 ? c->d[i] : 0.0;
  SMW_END
}

// outU32[5] = {degree, rational, periodic, nPoles, nKnots}; outF64[2] = {first, last}
int32_t smw_proj_bspline_info(uint32_t resultId, uint32_t hiddenFlag,
                              uint32_t index, uint32_t* outU32, double* outF64) {
  SMW_BEGIN
  if (outU32 == nullptr || outF64 == nullptr) {
    return fail(Status::ErrNullOut, "smw_proj_bspline_info: null out");
  }
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_bspline_info: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 4) {
    return fail(Status::ErrBadArg, "smw_proj_bspline_info: not a bspline");
  }
  outU32[0] = c->degree;
  outU32[1] = c->rational;
  outU32[2] = c->periodic;
  outU32[3] = c->nPoles;
  outU32[4] = c->nKnots;
  outF64[0] = c->first;
  outF64[1] = c->last;
  SMW_END
}

int32_t smw_proj_bspline_poles(uint32_t resultId, uint32_t hiddenFlag,
                               uint32_t index, double* out2n) {
  SMW_BEGIN
  if (out2n == nullptr) return fail(Status::ErrNullOut, "out2n is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_bspline_poles: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 4) {
    return fail(Status::ErrBadArg, "smw_proj_bspline_poles: not a bspline");
  }
  for (size_t i = 0; i < c->poles2.size(); ++i) out2n[i] = c->poles2[i];
  SMW_END
}

int32_t smw_proj_bspline_weights(uint32_t resultId, uint32_t hiddenFlag,
                                 uint32_t index, double* outN) {
  SMW_BEGIN
  if (outN == nullptr) return fail(Status::ErrNullOut, "outN is null");
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_bspline_weights: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 4) {
    return fail(Status::ErrBadArg, "smw_proj_bspline_weights: not a bspline");
  }
  const size_t n = c->weights.size();
  for (size_t i = 0; i < c->nPoles; ++i) outN[i] = i < n ? c->weights[i] : 1.0;
  SMW_END
}

int32_t smw_proj_bspline_knots(uint32_t resultId, uint32_t hiddenFlag,
                               uint32_t index, double* outKnots,
                               uint32_t* outMults) {
  SMW_BEGIN
  if (outKnots == nullptr || outMults == nullptr) {
    return fail(Status::ErrNullOut, "smw_proj_bspline_knots: null out");
  }
  void* p = nullptr;
  Status r = K().resolve(resultId, Kind::Projection, p);
  if (r != Status::Ok) return fail(r, "smw_proj_bspline_knots: bad projection id");
  const ProjCurve* c = pick(static_cast<const ProjectionData*>(p), hiddenFlag, index);
  if (c == nullptr || c->kind != 4) {
    return fail(Status::ErrBadArg, "smw_proj_bspline_knots: not a bspline");
  }
  for (size_t i = 0; i < c->knots.size(); ++i) {
    outKnots[i] = c->knots[i];
    outMults[i] = c->mults[i];
  }
  SMW_END
}

}  // extern "C"
