// Internal helpers shared by every export translation unit. The public header
// (smlib_kernel.h) stays free of SMLib includes; this one may still stay
// SMLib-free so geometry TUs choose their own kernel headers.
#ifndef SMLIB_WASM_FACADE_SMW_INTERNAL_H
#define SMLIB_WASM_FACADE_SMW_INTERNAL_H

#include <string>

#include "smlib_kernel.h"

// SM_SUCCESS from source/SMLib/inc/SmMessages.h:45.
constexpr long kSmSuccess = 1000;

namespace smw {

inline Kernel& K() { return Kernel::instance(); }

inline int32_t fail(Status st, const std::string& msg, long sm = 0) {
  return static_cast<int32_t>(K().fail(st, msg, sm));
}

// Resolves ids accepted by the SmApiTranslate/ScaleByPt/Rotate/Transform
// family (they take SmObject*): Solid, owned Curve, Surface. Borrowed curves
// (owner != 0) are rejected: mutating a brep-owned curve behind the brep's
// back would desync its caches. Face/Edge/Mesh ids are ErrWrongKind.
inline Status resolveTransformable(Id id, void*& outPtr) {
  Status r = K().resolve(id, Kind::Solid, outPtr);
  if (r == Status::Ok) return r;
  if (r == Status::ErrWrongKind) {
    r = K().resolve(id, Kind::Curve, outPtr);
    if (r == Status::Ok) {
      const Slot* s = K().find(id);
      if (s != nullptr && s->owner != 0) return Status::ErrBadArg;
      return r;
    }
    if (r == Status::ErrWrongKind) {
      return K().resolve(id, Kind::Surface, outPtr);
    }
  }
  return r;
}

}  // namespace smw

#define SMW_BEGIN           \
  smw::K().clearError();    \
  try {
#define SMW_END                                                           \
  }                                                                       \
  catch (const std::bad_alloc&) {                                         \
    return smw::fail(Status::ErrOom, "out of memory");                    \
  }                                                                       \
  catch (const std::exception& e) {                                       \
    return smw::fail(Status::ErrInternal, e.what());                      \
  }                                                                       \
  catch (...) {                                                           \
    return smw::fail(Status::ErrInternal, "unknown C++ exception");       \
  }                                                                       \
  return static_cast<int32_t>(Status::Ok);

#endif  // SMLIB_WASM_FACADE_SMW_INTERNAL_H
