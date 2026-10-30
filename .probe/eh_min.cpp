// P0-a toolchain self-check: does `-fwasm-exceptions` produce a module with no
// `env.invoke_*` imports?  This file is a throwaway probe, not part of facade.
#include <stdexcept>
#include <cstring>

extern "C" {

int probe_add(int a, int b) { return a + b; }

// throw + catch entirely inside wasm
int probe_throw_catch(int x) {
  try {
    if (x < 0) throw std::runtime_error("negative");
    return x * 2;
  } catch (const std::exception&) {
    return -1;
  }
}

// allocates, so malloc/heap paths are exercised too
int probe_alloc(int n) {
  char* p = (char*)malloc((size_t)n);
  if (!p) return -2;
  memset(p, 0xAB, (size_t)n);
  int r = p[0];
  free(p);
  return r;
}

// ---- indirect call through a vtable: this is what makes emscripten emit
// ---- `env.invoke_*` shims under the JS-based EH model.
namespace {
struct Base {
  virtual ~Base() = default;
  virtual int f(int x) const = 0;
};
struct Derived : Base {
  int f(int x) const override {
    if (x < 0) throw std::runtime_error("derived");
    return x + 1;
  }
};
}  // namespace

int probe_virtual(int x) {
  Derived d;
  const Base* b = &d;
  try {
    return b->f(x);
  } catch (const std::exception&) {
    return -1;
  }
}

// indirect call that does NOT throw: isolates "call_indirect exists" from "EH"
int probe_virtual_noeh(int x) {
  Derived d;
  const Base* b = &d;
  return b->f(x < 0 ? -x : x);
}

}
