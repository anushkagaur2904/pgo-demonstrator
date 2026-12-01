"""
Smoke tests for the PGO Demonstrator. They run the REAL pipeline (g++, the
binaries, objdump) through Flask's test client, so g++ and objdump must be
installed. Run from the project root:

    python -m unittest discover -s tests -v

The tests assert correctness properties (profile files exist, outputs match,
inputs are validated). They deliberately do NOT assert that PGO is faster,
because PGO gives no speedup guarantee.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import app as pgo  # noqa: E402


@unittest.skipUnless(pgo.environment()["ready"], "GNU g++ is not available")
class PipelineTests(unittest.TestCase):
    def setUp(self):
        self.client = pgo.app.test_client()

    def new_run(self, sample="vm_interpreter", preset="small", runs=3):
        resp = self.client.post("/api/runs", json={"sample": sample, "preset": preset, "runs": runs})
        self.assertEqual(resp.status_code, 200, resp.json)
        rid = resp.json["run"]["id"]
        self.addCleanup(lambda: self.client.delete(f"/api/runs/{rid}"))
        return rid

    def step(self, rid, name):
        resp = self.client.post(f"/api/runs/{rid}/steps/{name}")
        self.assertEqual(resp.status_code, 200, resp.json)
        self.assertTrue(resp.json["ok"])
        return resp.json

    def test_full_pipeline_for_every_sample(self):
        for sample in pgo.SAMPLES:
            with self.subTest(sample=sample):
                rid = self.new_run(sample)
                results = {name: self.step(rid, name) for name in pgo.STEP_ORDER}
                # Profile data really was produced and then used without warnings.
                self.assertGreater(len(results["profile_run"]["gcda_files"]), 0)
                self.assertEqual(results["pgo_build"]["compiler_warnings"], "")
                self.assertIn("-fprofile-generate", " ".join(results["instrument_build"]["flags"]))
                self.assertIn("-fprofile-use", " ".join(results["pgo_build"]["flags"]))
                # Same number of timed runs for both binaries.
                self.assertEqual(results["baseline_run"]["wall"]["n"], 3)
                self.assertEqual(results["pgo_run"]["wall"]["n"], 3)
                self.assertIn(results["pgo_run"]["comparison"]["wall"]["verdict"],
                              {"faster", "slower", "inconclusive"})
                # Assembly was extracted from both binaries.
                self.assertGreater(len(results["compare"]["baseline"]["lines"]), 5)
                self.assertGreater(len(results["compare"]["pgo"]["lines"]), 5)

    def test_interleaved_rebench(self):
        rid = self.new_run()
        for name in ("baseline_build", "baseline_run", "instrument_build", "profile_run", "pgo_build", "pgo_run"):
            self.step(rid, name)
        res = self.step(rid, "rebench")
        self.assertEqual(res["baseline"]["wall"]["n"], res["pgo"]["wall"]["n"])

    def test_dependencies_are_enforced(self):
        rid = self.new_run()
        resp = self.client.post(f"/api/runs/{rid}/steps/pgo_build")
        self.assertEqual(resp.status_code, 409)

    def test_rerun_invalidates_downstream(self):
        rid = self.new_run()
        for name in ("instrument_build", "profile_run"):
            self.step(rid, name)
        self.step(rid, "instrument_build")
        state = self.client.get(f"/api/runs/{rid}").json
        self.assertNotIn("profile_run", state["steps"])

    def test_input_validation(self):
        bad = [
            {"sample": "../../etc/passwd", "preset": "small", "runs": 5},
            {"sample": "vm_interpreter", "preset": "gigantic", "runs": 5},
            {"sample": "vm_interpreter", "preset": "small", "runs": 1000},
            {"sample": "vm_interpreter", "preset": "small", "runs": "x"},
        ]
        for body in bad:
            with self.subTest(body=body):
                self.assertEqual(self.client.post("/api/runs", json=body).status_code, 400)

    def test_no_path_traversal_or_unknown_steps(self):
        self.assertEqual(self.client.get("/api/runs/..%2f..%2fetc").status_code, 404)
        rid = self.new_run()
        self.assertEqual(self.client.post(f"/api/runs/{rid}/steps/not_a_step").status_code, 404)


if __name__ == "__main__":
    unittest.main()
