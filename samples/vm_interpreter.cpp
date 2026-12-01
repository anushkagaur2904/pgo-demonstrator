// ---------------------------------------------------------------------------
// Sample 2: Bytecode Interpreter
//
// A tiny register VM executes a pseudo-random but *skewed* instruction stream:
// ADD/XOR/MUL dominate, while DIV/MOD/TRAP are rare. Interpreters are a
// classic PGO target because the switch dispatch and block layout depend on
// which opcodes are actually hot.
//
// Usage: ./prog <program_length> <passes> <seed>
// Output (stdout):  checksum=<hex>   and   kernel_ms=<float>
// ---------------------------------------------------------------------------
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>

enum Op : uint8_t { ADD, XOR, MUL, SHL, SUB, MOD, DIV, TRAP };

struct Insn { uint8_t op; uint8_t dst; uint8_t src; uint8_t imm; };

static inline uint32_t next_rand(uint64_t &s) {
    s = s * 6364136223846793005ULL + 1442695040888963407ULL;
    return static_cast<uint32_t>(s >> 32);
}

__attribute__((noinline)) static uint64_t trap_handler(uint64_t a, uint8_t imm) {
    uint64_t x = a;
    for (int i = 0; i < 24; ++i) x = (x ^ imm) * 0x100000001B3ULL + i;   // slow, rare
    return x;
}

// The interpreter loop we will inspect in the assembly comparison.
extern "C" __attribute__((noinline))
uint64_t run_vm(const Insn *code, size_t len, uint64_t salt) {
    uint64_t r[8];
    for (int i = 0; i < 8; ++i) r[i] = salt * (i + 3) + 0x1234567ULL;

    for (size_t pc = 0; pc < len; ++pc) {
        const Insn &in = code[pc];
        uint64_t &d = r[in.dst & 7];
        const uint64_t s = r[in.src & 7];
        switch (in.op) {
            case ADD:  d = d + s + in.imm;                  break;   // ~35 %
            case XOR:  d = d ^ (s + in.imm);                break;   // ~28 %
            case MUL:  d = d * (s | 1) + in.imm;            break;   // ~17 %
            case SHL:  d = (d << (in.imm & 15)) | (d >> 3); break;   // ~10 %
            case SUB:  d = d - s;                           break;   //  ~6 %
            case MOD:  d = d % ((s & 0xFFFF) + 7);          break;   // ~2.5 %
            case DIV:  d = d / ((s & 0xFFFF) + 3);          break;   // ~1.2 %
            case TRAP: d = trap_handler(d, in.imm);         break;   // ~0.3 %
        }
    }
    uint64_t h = 0;
    for (int i = 0; i < 8; ++i) h = h * 1000003ULL ^ r[i];
    return h;
}

int main(int argc, char **argv) {
    size_t   len    = argc > 1 ? std::strtoull(argv[1], nullptr, 10) : 1000000;
    unsigned passes = argc > 2 ? static_cast<unsigned>(std::strtoul(argv[2], nullptr, 10)) : 5;
    uint64_t seed   = argc > 3 ? std::strtoull(argv[3], nullptr, 10) : 1;

    // Build the program (not timed) with a skewed opcode distribution.
    std::vector<Insn> code(len);
    uint64_t s = seed;
    for (auto &in : code) {
        uint32_t r = next_rand(s);
        uint32_t p = r % 1000;
        uint8_t op;
        if      (p < 350) op = ADD;
        else if (p < 630) op = XOR;
        else if (p < 800) op = MUL;
        else if (p < 900) op = SHL;
        else if (p < 960) op = SUB;
        else if (p < 985) op = MOD;
        else if (p < 997) op = DIV;
        else              op = TRAP;
        in.op  = op;
        in.dst = static_cast<uint8_t>(r >> 10);
        in.src = static_cast<uint8_t>(r >> 14);
        in.imm = static_cast<uint8_t>(r >> 18);
    }

    auto t0 = std::chrono::steady_clock::now();
    uint64_t total = 0;
    for (unsigned p = 0; p < passes; ++p)
        total = total * 1000003ULL + run_vm(code.data(), code.size(), p + 1);
    auto t1 = std::chrono::steady_clock::now();

    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    std::printf("checksum=%016llx\n", static_cast<unsigned long long>(total));
    std::printf("kernel_ms=%.3f\n", ms);
    return 0;
}
