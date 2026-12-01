// ---------------------------------------------------------------------------
// Sample 1: Skewed Branch Classifier
//
// A stream of 32-bit "records" is classified by the low byte of each record.
// The distribution is heavily skewed:   ~90 % common,  ~8 % uncommon,
// ~2 % rare,  <0.5 % error.  Without a profile GCC has to guess which branch
// is hot.  With a profile it can lay out the common path as straight-line
// fall-through code and move the rare/error handlers out of the hot loop.
//
// Usage: ./prog <records> <passes> <seed>
// Output (stdout):  checksum=<hex>   and   kernel_ms=<float>
// ---------------------------------------------------------------------------
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>

// Small deterministic PRNG (LCG) so every run sees *identical* input data.
static inline uint32_t next_rand(uint64_t &s) {
    s = s * 6364136223846793005ULL + 1442695040888963407ULL;
    return static_cast<uint32_t>(s >> 32);
}

// Rarely-used slow paths. They are noinline so they stay real calls.
__attribute__((noinline)) static uint64_t handle_rare(uint32_t v, uint64_t acc) {
    uint64_t x = acc ^ v;
    for (int i = 0; i < 12; ++i) x = x * 0x9E3779B97F4A7C15ULL + (x >> 29);
    return x;
}

__attribute__((noinline)) static uint64_t handle_error(uint32_t v, uint64_t acc) {
    uint64_t x = acc + v;
    for (int i = 0; i < 40; ++i) x ^= (x << 7) + (x >> 5) + i;
    return x;
}

// The hot function we will inspect in the assembly comparison.
// extern "C" + noinline => the symbol name stays exactly "classify_records".
extern "C" __attribute__((noinline))
uint64_t classify_records(const uint32_t *recs, size_t n, uint64_t salt) {
    uint64_t acc = salt;
    for (size_t i = 0; i < n; ++i) {
        uint32_t v = recs[i];
        uint32_t kind = v & 0xFFu;
        if (kind < 230) {                    // ~90 %  common path
            acc += (v >> 8) * 3u + 1u;
        } else if (kind < 250) {             // ~8 %   uncommon path
            acc ^= (v >> 8) + (acc << 1);
        } else if (kind < 255) {             // ~2 %   rare path
            acc += handle_rare(v, acc);
        } else {                             // <0.5 % error path
            acc += handle_error(v, acc);
        }
    }
    return acc;
}

int main(int argc, char **argv) {
    // Defaults are used if arguments are missing (the server always passes them).
    size_t   records = argc > 1 ? std::strtoull(argv[1], nullptr, 10) : 1000000;
    unsigned passes  = argc > 2 ? static_cast<unsigned>(std::strtoul(argv[2], nullptr, 10)) : 5;
    uint64_t seed    = argc > 3 ? std::strtoull(argv[3], nullptr, 10) : 1;

    // Generate input (not timed): bytes drawn so that the branch mix is skewed.
    std::vector<uint32_t> data(records);
    uint64_t s = seed;
    for (auto &d : data) {
        uint32_t r = next_rand(s);
        uint32_t pick = r % 1000;            // 0..999
        uint32_t kind;
        if (pick < 900)       kind = r % 230;              // common
        else if (pick < 980)  kind = 230 + (r >> 8) % 20;  // uncommon
        else if (pick < 996)  kind = 250 + (r >> 8) % 5;   // rare
        else                  kind = 255;                  // error
        d = (r & 0xFFFFFF00u) | kind;
    }

    auto t0 = std::chrono::steady_clock::now();
    uint64_t total = 0;
    for (unsigned p = 0; p < passes; ++p)
        total = total * 1000003ULL + classify_records(data.data(), data.size(), p + 1);   // salt prevents hoisting
    auto t1 = std::chrono::steady_clock::now();

    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    std::printf("checksum=%016llx\n", static_cast<unsigned long long>(total));
    std::printf("kernel_ms=%.3f\n", ms);
    return 0;
}
