// ---------------------------------------------------------------------------
// Sample 3: Polymorphic Dispatch
//
// A shuffled array of Shape pointers is processed through a virtual call.
// One concrete type (Rect) dominates (~80 %). With value profiling, GCC can
// learn the dominant call target and speculatively devirtualize / inline it
// ("indirect call promotion"), guarded by a cheap pointer comparison.
//
// Usage: ./prog <objects> <passes> <seed>
// Output (stdout):  checksum=<hex>   and   kernel_ms=<float>
// ---------------------------------------------------------------------------
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>

struct Shape {
    virtual ~Shape() {}
    virtual uint64_t weight(uint32_t k) const = 0;
};
struct Rect : Shape {
    uint32_t w, h;
    uint64_t weight(uint32_t k) const override { return (uint64_t)w * h + k; }
};
struct Circle : Shape {
    uint32_t r;
    uint64_t weight(uint32_t k) const override { return (uint64_t)r * r * 3 + (k ^ r); }
};
struct Tri : Shape {
    uint32_t b, h;
    uint64_t weight(uint32_t k) const override { return ((uint64_t)b * h >> 1) + (k << 1); }
};
struct Poly : Shape {
    uint32_t sides, len;
    uint64_t weight(uint32_t k) const override {
        uint64_t x = k;
        for (uint32_t i = 0; i < sides; ++i) x += (uint64_t)len * (i + 1);   // rare, slower
        return x;
    }
};

static inline uint32_t next_rand(uint64_t &s) {
    s = s * 6364136223846793005ULL + 1442695040888963407ULL;
    return static_cast<uint32_t>(s >> 32);
}

// The hot function we will inspect in the assembly comparison.
extern "C" __attribute__((noinline))
uint64_t sum_weights(Shape *const *shapes, size_t n, uint32_t salt) {
    uint64_t sum = salt;
    for (size_t i = 0; i < n; ++i)
        sum += shapes[i]->weight(static_cast<uint32_t>(i) ^ salt);   // virtual call
    return sum;
}

int main(int argc, char **argv) {
    size_t   n      = argc > 1 ? std::strtoull(argv[1], nullptr, 10) : 1000000;
    unsigned passes = argc > 2 ? static_cast<unsigned>(std::strtoul(argv[2], nullptr, 10)) : 5;
    uint64_t seed   = argc > 3 ? std::strtoull(argv[3], nullptr, 10) : 1;

    // Object pools (not timed). Types are chosen randomly => the virtual
    // call target is data-dependent, but heavily skewed towards Rect.
    std::vector<Rect>   rects(n);
    std::vector<Circle> circles(n);
    std::vector<Tri>    tris(n);
    std::vector<Poly>   polys(n);
    std::vector<Shape *> shapes(n);

    uint64_t s = seed;
    for (size_t i = 0; i < n; ++i) {
        uint32_t r = next_rand(s);
        uint32_t p = r % 100;
        if (p < 80)      { rects[i].w = (r >> 8) % 97 + 1;   rects[i].h = (r >> 16) % 89 + 1;   shapes[i] = &rects[i]; }
        else if (p < 92) { circles[i].r = (r >> 8) % 61 + 1;                                     shapes[i] = &circles[i]; }
        else if (p < 98) { tris[i].b = (r >> 8) % 73 + 1;    tris[i].h = (r >> 16) % 79 + 1;    shapes[i] = &tris[i]; }
        else             { polys[i].sides = (r >> 8) % 6 + 3; polys[i].len = (r >> 16) % 50 + 1; shapes[i] = &polys[i]; }
    }

    auto t0 = std::chrono::steady_clock::now();
    uint64_t total = 0;
    for (unsigned p = 0; p < passes; ++p)
        total = total * 1000003ULL + sum_weights(shapes.data(), shapes.size(), p + 1);
    auto t1 = std::chrono::steady_clock::now();

    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    std::printf("checksum=%016llx\n", static_cast<unsigned long long>(total));
    std::printf("kernel_ms=%.3f\n", ms);
    return 0;
}
