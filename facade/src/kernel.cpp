// Arena implementation. Deliberately free of SMLib headers: this file knows
// about ids, kinds and generations, not about geometry. That keeps the ownership
// model unit-testable on its own and makes `disposePtr` the single place that
// knows how to destroy a payload.
#include "smlib_kernel.h"

#include <algorithm>
#include <unordered_set>

namespace smw {

Kernel& Kernel::instance() {
  static Kernel k;
  return k;
}

Status Kernel::init() {
  if (initialized_) return Status::Ok;
  initialized_ = true;
  return Status::Ok;
}

Id Kernel::store(Kind kind, void* ptr, Id owner, uint32_t index,
                 uint32_t topoGen) {
  const Id id = nextId_++;
  Slot s;
  s.kind = kind;
  s.ptr = ptr;
  s.owner = owner;
  s.index = index;
  s.topoGen = topoGen;
  s.alive = true;
  slots_.emplace(id, s);
  return id;
}

Id Kernel::findOrCreate(Kind kind, void* ptr, Id owner, uint32_t index,
                        uint32_t topoGen) {
  for (const auto& kv : slots_) {
    const Slot& s = kv.second;
    if (s.alive && s.kind == kind && s.owner == owner && s.index == index &&
        s.topoGen == topoGen && s.ptr == ptr) {
      return kv.first;
    }
  }
  return store(kind, ptr, owner, index, topoGen);
}

const Slot* Kernel::find(Id id) const {
  auto it = slots_.find(id);
  return it == slots_.end() ? nullptr : &it->second;
}

Status Kernel::resolve(Id id, Kind expected, void*& outPtr) const {
  auto it = slots_.find(id);
  if (it == slots_.end()) {
    // A released id is reported as ErrUseAfterRelease when the graveyard is
    // enabled (debug builds), which turns a UAF into a red test instead of a
    // device crash.
    if (graveyardContains(id)) return Status::ErrUseAfterRelease;
    return Status::ErrBadId;
  }
  const Slot& s = it->second;
  if (s.kind != expected) return Status::ErrWrongKind;

  // I3 is checked BEFORE the liveness check, on purpose. A sub-shape that was
  // invalidated because its owner's topology moved on is a different diagnosis
  // from "this id was released", and collapsing the two into ErrBadId throws
  // away the one fact that explains the failure.
  if (s.owner != 0) {
    auto oit = slots_.find(s.owner);
    if (oit == slots_.end() || !oit->second.alive) {
      return Status::ErrStaleSubshape;
    }
    if (oit->second.topoGen != s.topoGen) return Status::ErrStaleSubshape;
  }

  if (!s.alive) {
    if (graveyardContains(id)) return Status::ErrUseAfterRelease;
    return Status::ErrBadId;
  }
  outPtr = s.ptr;
  return Status::Ok;
}

bool Kernel::release(Id id) {
  auto it = slots_.find(id);
  if (it == slots_.end()) return false;
  Slot& s = it->second;
  if (!s.alive) return false;

  // Sub-shape slots are borrowed: the owner owns the memory, so we only drop
  // the registration. A borrowed Curve (SmEdge::GetCurve, owner = brep id) is
  // the same deal. Anything else goes through disposePtr.
  if (s.ptr != nullptr) {
    const bool borrowed = s.kind == Kind::Face || s.kind == Kind::Edge ||
                          (s.kind == Kind::Curve && s.owner != 0);
    if (!borrowed) disposePtr(s.kind, s.ptr);
  }
  s.ptr = nullptr;
  s.alive = false;

  // Releasing an owner also invalidates everything borrowed from it, otherwise
  // the slots would outlive the memory they point into (leak archaeology §3.4).
  for (auto& kv : slots_) {
    if (kv.second.owner == id) kv.second.alive = false;
  }

  if (graveyardEnabled_) {
    graveyard_.emplace(id, s);
  } else {
    slots_.erase(it);
  }
  return true;
}

bool Kernel::tombstone(Id id) {
  auto it = slots_.find(id);
  if (it == slots_.end()) return false;
  Slot& s = it->second;
  if (!s.alive) return false;
  // Payload ownership moved into a kernel object: the id dies here, the memory
  // must NOT be disposed. Borrowers of this slot (none exist for curves today)
  // are invalidated exactly like release() would.
  s.ptr = nullptr;
  s.alive = false;
  for (auto& kv : slots_) {
    if (kv.second.owner == id) kv.second.alive = false;
  }
  if (graveyardEnabled_) {
    graveyard_.emplace(id, s);
  } else {
    slots_.erase(it);
  }
  return true;
}

void* Kernel::detach(Id id) {
  auto it = slots_.find(id);
  if (it == slots_.end()) return nullptr;
  void* p = it->second.ptr;
  // Sub-shapes registered under this id lose their owner. They are borrowed
  // memory, so they are not freed here; resolve() will reject them as stale.
  for (auto& kv : slots_) {
    if (kv.second.owner == id) kv.second.alive = false;
  }
  slots_.erase(it);
  return p;
}

void Kernel::releaseAll() {
  std::vector<Id> ids;
  ids.reserve(slots_.size());
  for (const auto& kv : slots_) ids.push_back(kv.first);
  // Ascending id == creation order. slots_ iterates arbitrarily
  // (unordered_map); a payload transferred out of an older slot into a
  // younger one (smw_planar_faces consuming a borrowed curve) must have the
  // original owner deleted first, or its ~SmEdge reads the owner
  // back-pointer of a curve the younger slot already deleted.
  std::sort(ids.begin(), ids.end());
  for (Id id : ids) release(id);
}

uint32_t Kernel::releaseSince(Id mark) {
  std::vector<Id> ids;
  for (const auto& kv : slots_) {
    if (kv.first >= mark) ids.push_back(kv.first);
  }
  std::sort(ids.begin(), ids.end());
  uint32_t n = 0;
  for (Id id : ids) {
    if (release(id)) ++n;
  }
  return n;
}

uint32_t Kernel::releaseExcept(const Id* keepIds, uint32_t nKeep) {
  std::unordered_set<Id> keep;
  if (keepIds != nullptr) keep.insert(keepIds, keepIds + nKeep);
  std::vector<Id> toRelease;
  std::vector<Id> toErase;
  for (const auto& kv : slots_) {
    const Slot& s = kv.second;
    if (!s.alive) {
      // Owner release/tombstone/detach/bumpTopology mark their borrowers dead
      // but leave the registration in the table; sweep them here so
      // once-per-statement calls cannot grow the arena without bound.
      // In graveyard mode dead entries stay for ErrUseAfterRelease diagnosis.
      if (!graveyardEnabled_) toErase.push_back(kv.first);
      continue;
    }
    if (keep.find(kv.first) != keep.end()) continue;
    const bool borrowed = s.kind == Kind::Face || s.kind == Kind::Edge ||
                          (s.kind == Kind::Curve && s.owner != 0);
    if (!borrowed) toRelease.push_back(kv.first);
  }
  for (Id id : toErase) slots_.erase(id);
  // Ascending id == creation order (slots_ iterates arbitrarily): an owner
  // whose payload was transferred into a younger slot is released first.
  std::sort(toRelease.begin(), toRelease.end());
  uint32_t n = 0;
  for (Id id : toRelease) {
    if (release(id)) ++n;
  }
  return n;
}

void Kernel::bumpTopology(Id owner) {
  auto it = slots_.find(owner);
  if (it == slots_.end() || !it->second.alive) return;
  it->second.topoGen += 1;
  // Every sub-shape captured against the previous generation is now stale; they
  // are not freed (the owner owns the memory) but any further use is rejected.
  for (auto& kv : slots_) {
    if (kv.second.owner == owner) kv.second.alive = false;
  }
}

uint32_t Kernel::liveCount(Kind kind) const {
  uint32_t n = 0;
  for (const auto& kv : slots_) {
    if (kv.second.alive && kv.second.kind == kind) ++n;
  }
  return n;
}

uint32_t Kernel::liveTotal() const {
  uint32_t n = 0;
  for (const auto& kv : slots_) {
    if (kv.second.alive) ++n;
  }
  return n;
}

bool Kernel::graveyardContains(Id id) const {
  return graveyard_.find(id) != graveyard_.end();
}

namespace {
const char* kindName(Kind k) {
  switch (k) {
    case Kind::Solid: return "Solid";
    case Kind::Face: return "Face";
    case Kind::Edge: return "Edge";
    case Kind::Mesh: return "Mesh";
    case Kind::Curve: return "Curve";
    case Kind::Surface: return "Surface";
    case Kind::Projection: return "Projection";
  }
  return "?";
}
}  // namespace

std::string Kernel::dumpLive() const {
  std::string out;
  for (const auto& kv : slots_) {
    const Slot& s = kv.second;
    if (!s.alive) continue;
    out += "id=";
    out += std::to_string(kv.first);
    out += " kind=";
    out += kindName(s.kind);
    out += " owner=";
    out += std::to_string(s.owner);
    out += " index=";
    out += std::to_string(s.index);
    out += " gen=";
    out += std::to_string(s.topoGen);
    out += "\n";
  }
  return out;
}

Status Kernel::fail(Status st, const std::string& msg, long smStatus) {
  lastStatus_ = st;
  lastMessage_ = msg;
  lastSmStatus_ = smStatus;
  return st;
}

void Kernel::clearError() {
  lastStatus_ = Status::Ok;
  lastMessage_.clear();
  lastSmStatus_ = 0;
}

}  // namespace smw
