// The only place that knows how to destroy an arena payload. Keeping it here
// means kernel.cpp can stay free of SMLib headers.
#include "smlib_kernel.h"

#include "SmBrep.h"
#include "SmCurve.h"
#include "SmEdge.h"
#include "SmFace.h"
#include "SmSurface.h"

namespace smw {

void disposePtr(Kind kind, void* ptr) {
  if (ptr == nullptr) return;
  switch (kind) {
    case Kind::Solid:
      // SM_API has no delete primitive for breps; the legacy bridge
      // (usd-brep/wasm-probe/src/SmApiBridgeEx.cpp: SmApiDeleteBrepEx) does
      // exactly this. Facade-side it happens in one audited place instead of
      // being scattered across a TypeScript adapter.
      delete static_cast<SmBrep*>(ptr);
      break;

    case Kind::Face:
    case Kind::Edge:
      // Borrowed from the owning solid. Deleting these would be a double free;
      // the owner's release invalidates the registrations instead.
      break;

    case Kind::Curve:
      // Owned curves only — kernel.cpp's release() never routes a borrowed
      // curve (owner != 0) here. SmCurve has a virtual destructor
      // (SmCurve.h:103), so this dispatches correctly for SmLine /
      // SmBSplineCurve / any other concrete curve.
      delete static_cast<SmCurve*>(ptr);
      break;

    case Kind::Surface:
      // Owned surfaces (SmApiCreateSurfaceFromOrderedPoints results).
      delete static_cast<SmSurface*>(ptr);
      break;

    case Kind::Mesh:
      // Tessellation / wireframe buffers (plan §5.5).
      disposeMesh(static_cast<MeshData*>(ptr));
      break;

    case Kind::Projection:
      disposeProjection(static_cast<ProjectionData*>(ptr));
      break;
  }
}

}  // namespace smw
