// Mesh slots (plan §5.5): tessellation and wireframe payloads. These are the
// only facade payloads that are raw data buffers rather than kernel objects.
//
// `smw_tessellate` ports the proven wasm-probe pipeline
// (SmApiTessellateEx.cpp): per-call unique context (so the SmTessSrfCache
// never survives into a later call), corner-snap repair of stale cached poly
// vertices, fan triangulation with independent-triangle encoding. The single
// contract change is I1: `groups` carries each face's index in the source
// brep's GetFaces order (0xFFFFFFFF when the poly face has no original brep
// face) instead of the legacy SmFace*.
//
// `smw_wireframe` ports SmApiTessellateBoundariesEx; wfEdges are Edge SLOT ids
// (find-or-create, plan §5.4), never SmEdge*.
#include "smw_internal.h"

#include <cstdlib>
#include <cstring>
#include <string>
#include <unordered_map>

#include "SmApiBrep.h"
#include "SmApiQueries.h"
#include "SmApiTessellationParams.h"
#include "SmBrep.h"
#include "SmEdge.h"
#include "SmFace.h"
#include "SmPoly.h"

using smw::Id;
using smw::Kind;
using smw::MeshData;
using smw::Slot;
using smw::Status;

namespace {
using smw::Kernel;
using smw::K;
using smw::fail;

constexpr uint32_t kNoFaceIndex = 0xFFFFFFFFu;

// Destroy a mesh payload. Everything is malloc'ed (never new'ed) so a single
// free() per buffer is the complete story; a null buffer inside a live mesh
// simply belongs to the other variant.
}  // namespace

namespace smw {

void disposeMesh(MeshData* m) {
  if (m == nullptr) return;
  ::free(m->positions);
  ::free(m->normals);
  ::free(m->indices);
  ::free(m->groups);
  ::free(m->wfPoints);
  ::free(m->wfCounts);
  ::free(m->wfEdges);
  ::free(m);
}

}  // namespace smw

extern "C" {

// Tessellate a solid into an independent-triangle mesh.
//
//   params: 5 doubles {chordHeightTol, curveAngleTolDeg,
//   surfaceAngleTolDeg, maxEdgeLength, maxAspectRatio}; 0.0 disables that
//   constraint (SmApiTessellationParams.h). NULL = kernel defaults
//   (SmTessellationDefaults: 25 degrees / 25 degrees).
//
// The result is a Mesh slot (variant 0): counts = {numVerts, numTris,
// numFaces, 0, 0}; positions/normals are f32[3V], indices u32[3T], groups
// u32[3F] = {triStart, triCount, faceIndex}. Mesh data must be copied out
// before smw_mesh_release frees it (the 2026-10-27 render-defect lesson).
int32_t smw_tessellate(uint32_t solidId, const double* params,
                       uint32_t* outMeshId) {
  SMW_BEGIN
  if (outMeshId == nullptr) return fail(Status::ErrNullOut, "outMeshId is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_tessellate: not a live solid id " + std::to_string(solidId));
  }
  SmBrep* brep = static_cast<SmBrep*>(p);

  SmTessellationParams tp;
  if (params != nullptr) {
    tp.dChordHeightTol = params[0];
    tp.dCurveAngleTolDeg = params[1];
    tp.dSurfaceAngleTolDeg = params[2];
    tp.dMaxEdgeLength = params[3];
    tp.dMaxAspectRatio = params[4];
  }

  // 1. Tessellate into a polygon mesh, in a per-call unique context. The
  // context (including the SmTessSrfCache) is destroyed with the poly before
  // returning, so no state survives into a later tessellation.
  SmPolyBrep* poly = nullptr;
  SmBoolean failedFaces = FALSE;
  ULONG numLamina = 0;
  SmTArray<SmTessellationFailure> failures;
  SmTessellationReport report;
  SmStatus st = brep->ConvertToPolyBrep(
      poly, failedFaces, numLamina, tp.dChordHeightTol, tp.dCurveAngleTolDeg,
      tp.dSurfaceAngleTolDeg, tp.dMaxEdgeLength, tp.dMaxAspectRatio,
      /*bAdvancingFront=*/FALSE, /*bSmoothResults=*/FALSE,
      /*bPropagateAttribs=*/TRUE, /*bCreateUniqueContext=*/TRUE, &failures,
      &report);
  if (st != kSmSuccess || poly == nullptr) {
    if (poly != nullptr) {
      const SmContext* ctx = poly->GetContext();
      delete poly;
      if (ctx != nullptr) delete ctx;
    }
    return fail(Status::ErrKernel, "ConvertToPolyBrep failed", st);
  }
  // SmApiTessellate rejects partial meshes; mirror that.
  if (!failures.IsEmpty()) {
    const SmContext* ctx = poly->GetContext();
    delete poly;
    if (ctx != nullptr) delete ctx;
    return fail(Status::ErrKernel, "tessellation produced failed faces");
  }
  const SmContext* uniqueCtx = poly->GetContext();
  if (uniqueCtx == nullptr) {
    delete poly;
    return fail(Status::ErrKernel, "tessellation context missing");
  }

  // 2. Face index map for the I1 groups payload.
  SmTArray<SmFace*> srcFaces;
  SmApiGetFaces(brep, srcFaces);
  std::unordered_map<const SmFace*, uint32_t> faceIndex;
  faceIndex.reserve(srcFaces.GetSize());
  for (ULONG i = 0; i < srcFaces.GetSize(); ++i) {
    faceIndex.emplace(srcFaces[i], static_cast<uint32_t>(i));
  }

  // 3. Count triangles per polygon face (fan from the outer loop).
  SmTArray<SmPolyFace*> polyFaces;
  poly->GetPolyFaces(polyFaces);
  const ULONG numFaces = polyFaces.GetSize();
  ULONG numTris = 0;
  SmTArray<SmPolyEdge*> loopEdges;
  for (ULONG i = 0; i < numFaces; ++i) {
    SmPolyFace* f = polyFaces[i];
    if (f == nullptr) continue;
    SmPolyLoop* outer = f->GetOuterPolyLoop();
    if (outer == nullptr) continue;
    loopEdges.ReSet();
    outer->GetPolyEdges(loopEdges);
    const ULONG n = loopEdges.GetSize();
    if (n < 3) continue;  // degenerate / vertex-only loop
    numTris += (n - 2);
  }
  if (numTris == 0) {
    delete poly;
    delete uniqueCtx;
    return fail(Status::ErrKernel, "tessellation produced no triangles");
  }
  const ULONG numVerts = numTris * 3;

  // calloc, not malloc: the MeshData default member initializers do not run
  // through malloc, and disposeMesh frees every field -- an uninitialized
  // other-variant pointer would trap the whole wasm instance on release.
  MeshData* m = static_cast<MeshData*>(::calloc(1, sizeof(MeshData)));
  float* positions = static_cast<float*>(::malloc(numVerts * 3 * sizeof(float)));
  float* normals = static_cast<float*>(::malloc(numVerts * 3 * sizeof(float)));
  uint32_t* indices =
      static_cast<uint32_t*>(::malloc(numTris * 3 * sizeof(uint32_t)));
  uint32_t* groups =
      static_cast<uint32_t*>(::malloc(numFaces * 3 * sizeof(uint32_t)));
  if (m == nullptr || positions == nullptr || normals == nullptr ||
      indices == nullptr || groups == nullptr) {
    ::free(m);
    ::free(positions);
    ::free(normals);
    ::free(indices);
    ::free(groups);
    delete poly;
    delete uniqueCtx;
    return fail(Status::ErrOom, "mesh buffer allocation failed");
  }
  m->positions = positions;
  m->normals = normals;
  m->indices = indices;
  m->groups = groups;
  m->counts[0] = static_cast<uint32_t>(numVerts);
  m->counts[1] = static_cast<uint32_t>(numTris);
  m->counts[2] = static_cast<uint32_t>(numFaces);
  m->counts[3] = 0;  // variant 0: tessellate
  m->counts[4] = 0;

  // 4. Pass A -- collect every polygon corner across all faces. The kernel can
  // cache a stale SmPolyVertex point on a brep corner for one face while every
  // other face sharing that corner is correct; grouping corners by original
  // brep vertex pointer and snapping the minority to the majority repairs
  // exactly that without touching intact meshes.
  struct CornerRec {
    uintptr_t orig;
    ULONG face;
    ULONG corner;
  };
  const ULONG cornerBudget = numTris + 2 * numFaces;
  double* allPts =
      static_cast<double*>(::malloc(cornerBudget * 3 * sizeof(double)));
  ULONG* faceN = static_cast<ULONG*>(::calloc(numFaces, sizeof(ULONG)));
  ULONG* faceStart = static_cast<ULONG*>(::calloc(numFaces, sizeof(ULONG)));
  CornerRec* recs =
      static_cast<CornerRec*>(::malloc(cornerBudget * sizeof(CornerRec)));
  if (allPts == nullptr || faceN == nullptr || faceStart == nullptr ||
      recs == nullptr) {
    ::free(allPts);
    ::free(faceN);
    ::free(faceStart);
    ::free(recs);
    smw::disposeMesh(m);
    delete poly;
    delete uniqueCtx;
    return fail(Status::ErrOom, "corner buffer allocation failed");
  }
  ULONG cornerCount = 0;
  ULONG totalCorners = 0;
  for (ULONG i = 0; i < numFaces; ++i) {
    SmPolyFace* f = polyFaces[i];
    if (f == nullptr) continue;
    SmPolyLoop* outer = f->GetOuterPolyLoop();
    if (outer == nullptr) continue;
    loopEdges.ReSet();
    outer->GetPolyEdges(loopEdges);
    const ULONG n = loopEdges.GetSize();
    if (n < 3) continue;
    faceStart[i] = totalCorners;
    faceN[i] = n;
    for (ULONG j = 0; j < n; ++j) {
      SmPolyEdge* e = loopEdges[j];
      SmPolyVertex* v = (e != nullptr) ? e->GetStartPolyVertex() : nullptr;
      SmPoint3d pt = (v != nullptr) ? v->GetPoint() : SmPoint3d(0.0, 0.0, 0.0);
      double* pd = allPts + (static_cast<size_t>(totalCorners) + j) * 3;
      pd[0] = pt.x;
      pd[1] = pt.y;
      pd[2] = pt.z;
      recs[cornerCount].orig = (v != nullptr)
                                   ? reinterpret_cast<uintptr_t>(v->GetOriginalVertex())
                                   : 0;
      recs[cornerCount].face = i;
      recs[cornerCount].corner = j;
      ++cornerCount;
    }
    totalCorners += n;
  }

  // Pass B -- group by original brep vertex; majority point wins.
  const double snapTol = 1e-3;
  for (ULONG a = 1; a < cornerCount; ++a) {  // insertion sort by orig
    CornerRec v = recs[a];
    ULONG b = a;
    while (b > 0 && recs[b - 1].orig > v.orig) {
      recs[b] = recs[b - 1];
      --b;
    }
    recs[b] = v;
  }
  {
    ULONG g = 0;
    while (g < cornerCount) {
      if (recs[g].orig == 0) {
        ++g;
        continue;
      }
      ULONG h = g;
      while (h < cornerCount && recs[h].orig == recs[g].orig) ++h;
      const ULONG groupSize = h - g;
      double bestX = 0.0, bestY = 0.0, bestZ = 0.0;
      ULONG bestCount = 0;
      for (ULONG a2 = g; a2 < h; ++a2) {
        const double* pa = allPts +
            (static_cast<size_t>(faceStart[recs[a2].face]) + recs[a2].corner) * 3;
        ULONG cnt = 0;
        for (ULONG b2 = g; b2 < h; ++b2) {
          const double* pb = allPts +
              (static_cast<size_t>(faceStart[recs[b2].face]) + recs[b2].corner) * 3;
          const double dx = pa[0] - pb[0], dy = pa[1] - pb[1], dz = pa[2] - pb[2];
          if (dx * dx + dy * dy + dz * dz < snapTol * snapTol) ++cnt;
        }
        if (cnt > bestCount) {
          bestCount = cnt;
          bestX = pa[0];
          bestY = pa[1];
          bestZ = pa[2];
        }
      }
      if (bestCount < groupSize) {
        for (ULONG a2 = g; a2 < h; ++a2) {
          double* pc = allPts +
              (static_cast<size_t>(faceStart[recs[a2].face]) + recs[a2].corner) * 3;
          const double dx = pc[0] - bestX, dy = pc[1] - bestY, dz = pc[2] - bestZ;
          if (dx * dx + dy * dy + dz * dz >= snapTol * snapTol) {
            pc[0] = bestX;
            pc[1] = bestY;
            pc[2] = bestZ;
          }
        }
      }
      g = h;
    }
  }

  // Pass C -- fan triangulation per face using the (possibly snapped) corners.
  ULONG triBase = 0;
  for (ULONG i = 0; i < numFaces; ++i) {
    const ULONG n = faceN[i];
    SmPolyFace* f = polyFaces[i];
    if (n < 3) {
      // Degenerate face: emit an empty group (the reference left these
      // uninitialized) with its face index when available.
      groups[i * 3 + 0] = static_cast<uint32_t>(triBase);
      groups[i * 3 + 1] = 0;
      const auto it = (f != nullptr)
                          ? faceIndex.find(f->GetOriginalFace())
                          : faceIndex.end();
      groups[i * 3 + 2] = it != faceIndex.end() ? it->second : kNoFaceIndex;
      continue;
    }
    const SmVector3d vNormal = f->GetNormal(TRUE, TRUE);
    const ULONG triCount = n - 2;
    const double* pd = allPts + static_cast<size_t>(faceStart[i]) * 3;
    for (ULONG j = 0; j < triCount; ++j) {
      const ULONG vBase = (triBase + j) * 3;
      const double corner[3][3] = {
          {pd[0], pd[1], pd[2]},
          {pd[(j + 1) * 3 + 0], pd[(j + 1) * 3 + 1], pd[(j + 1) * 3 + 2]},
          {pd[(j + 2) * 3 + 0], pd[(j + 2) * 3 + 1], pd[(j + 2) * 3 + 2]}};
      for (ULONG k = 0; k < 3; ++k) {
        positions[vBase * 3 + k * 3 + 0] = static_cast<float>(corner[k][0]);
        positions[vBase * 3 + k * 3 + 1] = static_cast<float>(corner[k][1]);
        positions[vBase * 3 + k * 3 + 2] = static_cast<float>(corner[k][2]);
        normals[vBase * 3 + k * 3 + 0] = static_cast<float>(vNormal.x);
        normals[vBase * 3 + k * 3 + 1] = static_cast<float>(vNormal.y);
        normals[vBase * 3 + k * 3 + 2] = static_cast<float>(vNormal.z);
      }
      indices[(triBase + j) * 3 + 0] = static_cast<uint32_t>(vBase + 0);
      indices[(triBase + j) * 3 + 1] = static_cast<uint32_t>(vBase + 1);
      indices[(triBase + j) * 3 + 2] = static_cast<uint32_t>(vBase + 2);
    }
    groups[i * 3 + 0] = static_cast<uint32_t>(triBase);  // triStart
    groups[i * 3 + 1] = static_cast<uint32_t>(triCount);  // triCount
    const auto it = faceIndex.find(f->GetOriginalFace());
    groups[i * 3 + 2] = it != faceIndex.end() ? it->second : kNoFaceIndex;
    triBase += triCount;
  }
  ::free(allPts);
  ::free(faceN);
  ::free(faceStart);
  ::free(recs);
  delete poly;
  delete uniqueCtx;
  *outMeshId = K().store(Kind::Mesh, m);
  SMW_END
}

// Wireframe polylines for the solid's edges (L1 meshShape wireframe contract).
// angleTolDeg <= 0 selects the L1 default (5 degrees).
//
// Result is a Mesh slot (variant 1): counts = {numPoints, numEdges, 0, 1, 0};
// wfPoints f64[3P], wfCounts u32[E] (points per edge), wfEdges u32[E] = Edge
// slot ids (find-or-create), so the caller can correlate wireframe segments
// with edge ids without ever seeing an SmEdge*.
int32_t smw_wireframe(uint32_t solidId, double angleTolDeg,
                      uint32_t* outMeshId) {
  SMW_BEGIN
  if (outMeshId == nullptr) return fail(Status::ErrNullOut, "outMeshId is null");
  void* p = nullptr;
  Status r = K().resolve(solidId, Kind::Solid, p);
  if (r != Status::Ok) {
    return fail(r, "smw_wireframe: not a live solid id " + std::to_string(solidId));
  }
  SmBrep* brep = static_cast<SmBrep*>(p);
  if (angleTolDeg <= 0.0) angleTolDeg = 5.0;  // L1 default

  SmTArray<SmPoint3d> points;
  SmTArray<ULONG> counts;
  SmTArray<SmEdge*> edges;
  long st = SmApiTessellateBoundaries(brep, angleTolDeg, points, counts, edges);
  if (st != kSmSuccess) {
    return fail(Status::ErrKernel, "SmApiTessellateBoundaries failed", st);
  }
  const ULONG numEdges = edges.GetSize();
  const ULONG numPoints = points.GetSize();
  if (numEdges == 0 || numPoints == 0) {
    return fail(Status::ErrKernel, "wireframe: brep has no boundaries");
  }

  // Edge slot ids (I1): find-or-create per plan §5.4, keyed by the owner's
  // current generation.
  SmTArray<SmEdge*> allEdges;
  SmApiGetEdges(brep, allEdges);
  std::unordered_map<const SmEdge*, uint32_t> edgeIndex;
  edgeIndex.reserve(allEdges.GetSize());
  for (ULONG i = 0; i < allEdges.GetSize(); ++i) {
    edgeIndex.emplace(allEdges[i], static_cast<uint32_t>(i));
  }
  const Slot* owner = K().find(solidId);
  const uint32_t gen = owner != nullptr ? owner->topoGen : 0;

  // calloc, not malloc: same rationale as smw_tessellate -- disposeMesh frees
  // every field and the tessellate-variant pointers must read as null.
  MeshData* m = static_cast<MeshData*>(::calloc(1, sizeof(MeshData)));
  double* wfPoints =
      static_cast<double*>(::malloc(numPoints * 3 * sizeof(double)));
  uint32_t* wfCounts =
      static_cast<uint32_t*>(::malloc(numEdges * sizeof(uint32_t)));
  uint32_t* wfEdges =
      static_cast<uint32_t*>(::malloc(numEdges * sizeof(uint32_t)));
  if (m == nullptr || wfPoints == nullptr || wfCounts == nullptr ||
      wfEdges == nullptr) {
    ::free(m);
    ::free(wfPoints);
    ::free(wfCounts);
    ::free(wfEdges);
    return fail(Status::ErrOom, "wireframe buffer allocation failed");
  }
  for (ULONG i = 0; i < numPoints; ++i) {
    wfPoints[i * 3 + 0] = points[i].x;
    wfPoints[i * 3 + 1] = points[i].y;
    wfPoints[i * 3 + 2] = points[i].z;
  }
  for (ULONG i = 0; i < numEdges; ++i) {
    wfCounts[i] = static_cast<uint32_t>(counts[i]);
    const auto it = edgeIndex.find(edges[i]);
    const uint32_t index =
        it != edgeIndex.end() ? it->second : 0xFFFFFFFFu;
    wfEdges[i] = K().findOrCreate(Kind::Edge, edges[i], solidId, index, gen);
  }
  m->wfPoints = wfPoints;
  m->wfCounts = wfCounts;
  m->wfEdges = wfEdges;
  m->counts[0] = static_cast<uint32_t>(numPoints);
  m->counts[1] = static_cast<uint32_t>(numEdges);
  m->counts[2] = 0;
  m->counts[3] = 1;  // variant 1: wireframe
  m->counts[4] = 0;
  *outMeshId = K().store(Kind::Mesh, m);
  SMW_END
}

// --- mesh accessors ---------------------------------------------------------
//
// Raw buffer addresses returned as int32: these are data out-buffers, not
// kernel object references, which is the one pointer form I1 permits. Returns
// 0 when the mesh does not carry that buffer (wrong variant or empty); the
// counts accessor says which variant is present.

int32_t smw_mesh_counts(uint32_t meshId, uint32_t* out5) {
  SMW_BEGIN
  if (out5 == nullptr) return fail(Status::ErrNullOut, "out5 is null");
  void* p = nullptr;
  Status r = K().resolve(meshId, Kind::Mesh, p);
  if (r != Status::Ok) {
    return fail(r, "smw_mesh_counts: not a live mesh id " + std::to_string(meshId));
  }
  const MeshData* m = static_cast<const MeshData*>(p);
  std::memcpy(out5, m->counts, sizeof(m->counts));
  SMW_END
}

// One pointer accessor per mesh buffer, generated so the resolve/fail pattern
// cannot drift between them. The success path returns the raw buffer address
// from inside the try block; SMW_END's trailing `return Ok` is unreachable by
// construction.
#define SMW_MESH_PTR(fn, field, what)                                    \
  int32_t fn(uint32_t meshId) {                                          \
    SMW_BEGIN                                                            \
    void* p = nullptr;                                                   \
    Status r = K().resolve(meshId, Kind::Mesh, p);                       \
    if (r != Status::Ok) {                                               \
      return fail(r, what ": not a live mesh id " +                      \
                          std::to_string(meshId));                       \
    }                                                                    \
    const MeshData* m = static_cast<const MeshData*>(p);                 \
    return static_cast<int32_t>(                                         \
        reinterpret_cast<uintptr_t>(m->field));                          \
    SMW_END                                                              \
  }

SMW_MESH_PTR(smw_mesh_positions_ptr, positions, "smw_mesh_positions_ptr")
SMW_MESH_PTR(smw_mesh_normals_ptr, normals, "smw_mesh_normals_ptr")
SMW_MESH_PTR(smw_mesh_indices_ptr, indices, "smw_mesh_indices_ptr")
SMW_MESH_PTR(smw_mesh_groups_ptr, groups, "smw_mesh_groups_ptr")
SMW_MESH_PTR(smw_mesh_wire_points_ptr, wfPoints, "smw_mesh_wire_points_ptr")
SMW_MESH_PTR(smw_mesh_wire_counts_ptr, wfCounts, "smw_mesh_wire_counts_ptr")
SMW_MESH_PTR(smw_mesh_wire_edges_ptr, wfEdges, "smw_mesh_wire_edges_ptr")

int32_t smw_mesh_release(uint32_t meshId) {
  SMW_BEGIN
  const Slot* s = K().find(meshId);
  if (s == nullptr || !s->alive || s->kind != Kind::Mesh) {
    return fail(Status::ErrWrongKind,
                "smw_mesh_release: not a live mesh id " + std::to_string(meshId));
  }
  if (!K().release(meshId)) {
    return fail(Status::ErrBadId,
                "smw_mesh_release: nothing to release for id " +
                    std::to_string(meshId));
  }
  SMW_END
}

}  // extern "C"
