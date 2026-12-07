/*
 * Copyright (c) 2026 Nathan Keynes <nkeynes@deadcoderemoval.net>
 *
 * This file is part of Fabr.
 *
 * Fabr is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later
 * version.
 *
 * Fabr is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
 * details.
 *
 * You should have received a copy of the GNU General Public License along with
 * Fabr. If not, see <https://www.gnu.org/licenses/>.
 */

import { expect } from "chai";
import { ITestResult } from "@fabr-build/core";
import { toGoTestReport } from "./GoTestReport";

/**
 * What `go test -json ./...` wrote for a module of three packages: `broken`,
 * which does not compile; `none`, with no tests; and `ok`, with a passing, a
 * failing, a skipped test, and one whose second subtest fails.
 */
const EVENTS = [
  '{"ImportPath":"example.com/gt/broken [example.com/gt/broken.test]","Action":"build-output","Output":"# example.com/gt/broken [example.com/gt/broken.test]\\n","Time":"2026-11-26T10:00:00Z"}',
  '{"ImportPath":"example.com/gt/broken [example.com/gt/broken.test]","Action":"build-output","Output":"broken/b.go:3:23: cannot use \\"s\\" (untyped string constant) as int value in return statement\\n"}',
  '{"ImportPath":"example.com/gt/broken [example.com/gt/broken.test]","Action":"build-fail"}',
  '{"Action":"start","Package":"example.com/gt/broken"}',
  '{"Action":"output","Package":"example.com/gt/broken","Output":"FAIL\\texample.com/gt/broken [build failed]\\n","OutputType":"frame"}',
  '{"Action":"fail","Package":"example.com/gt/broken","Elapsed":0,"FailedBuild":"example.com/gt/broken [example.com/gt/broken.test]"}',
  '{"Action":"start","Package":"example.com/gt/none"}',
  '{"Action":"output","Package":"example.com/gt/none","Output":"?   \\texample.com/gt/none\\t[no test files]\\n"}',
  '{"Action":"skip","Package":"example.com/gt/none","Elapsed":0}',
  '{"Action":"start","Package":"example.com/gt/ok"}',
  '{"Action":"run","Package":"example.com/gt/ok","Test":"TestPass"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestPass","Output":"=== RUN   TestPass\\n","OutputType":"frame"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestPass","Output":"    ok_test.go:5: hello\\n"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestPass","Output":"--- PASS: TestPass (0.00s)\\n","OutputType":"frame"}',
  '{"Action":"pass","Package":"example.com/gt/ok","Test":"TestPass","Elapsed":0}',
  '{"Action":"run","Package":"example.com/gt/ok","Test":"TestFail"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestFail","Output":"=== RUN   TestFail\\n","OutputType":"frame"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestFail","Output":"    ok_test.go:6: want 1, got 2\\n","OutputType":"error"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestFail","Output":"--- FAIL: TestFail (0.00s)\\n","OutputType":"frame"}',
  '{"Action":"fail","Package":"example.com/gt/ok","Test":"TestFail","Elapsed":0}',
  '{"Action":"run","Package":"example.com/gt/ok","Test":"TestSkip"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSkip","Output":"=== RUN   TestSkip\\n","OutputType":"frame"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSkip","Output":"    ok_test.go:7: not today\\n"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSkip","Output":"--- SKIP: TestSkip (0.00s)\\n","OutputType":"frame"}',
  '{"Action":"skip","Package":"example.com/gt/ok","Test":"TestSkip","Elapsed":0}',
  '{"Action":"run","Package":"example.com/gt/ok","Test":"TestSub"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub","Output":"=== RUN   TestSub\\n","OutputType":"frame"}',
  '{"Action":"run","Package":"example.com/gt/ok","Test":"TestSub/a"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub/a","Output":"=== RUN   TestSub/a\\n","OutputType":"frame"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub/a","Output":"--- PASS: TestSub/a (0.00s)\\n","OutputType":"frame"}',
  '{"Action":"pass","Package":"example.com/gt/ok","Test":"TestSub/a","Elapsed":0}',
  '{"Action":"run","Package":"example.com/gt/ok","Test":"TestSub/b"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub/b","Output":"=== RUN   TestSub/b\\n","OutputType":"frame"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub/b","Output":"    ok_test.go:10: b broke\\n","OutputType":"error"}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub/b","Output":"--- FAIL: TestSub/b (0.00s)\\n","OutputType":"frame"}',
  '{"Action":"fail","Package":"example.com/gt/ok","Test":"TestSub/b","Elapsed":0}',
  '{"Action":"output","Package":"example.com/gt/ok","Test":"TestSub","Output":"--- FAIL: TestSub (0.00s)\\n","OutputType":"frame"}',
  '{"Action":"fail","Package":"example.com/gt/ok","Test":"TestSub","Elapsed":0}',
  '{"Action":"output","Package":"example.com/gt/ok","Output":"FAIL\\n","OutputType":"frame"}',
  '{"Action":"output","Package":"example.com/gt/ok","Output":"FAIL\\texample.com/gt/ok\\t0.284s\\n","OutputType":"frame"}',
  '{"Time":"2026-11-26T10:00:01.5Z","Action":"fail","Package":"example.com/gt/ok","Elapsed":0.285}',
].join("\n");

describe("go test's events", () => {
  const report = toGoTestReport(EVENTS);
  const named = (name: string): ITestResult | undefined => report.results.tests.find(test => test.name === name);

  it("are each test's and subtest's outcome, in the order they started, named as Go names it, under its package", () => {
    expect(report.results.tests.map(test => [test.name, test.status])).to.deep.equal([
      ["TestPass", "passed"],
      ["TestFail", "failed"],
      ["TestSkip", "skipped"],
      ["TestSub", "failed"],
      ["TestSub/a", "passed"],
      ["TestSub/b", "failed"],
      ["example.com/gt/broken", "failed"],
    ]);
    expect(named("TestPass")?.filePath).to.equal("example.com/gt/ok");
    expect(report.results.summary).to.deep.include({ tests: 7, passed: 2, failed: 4, skipped: 1 });
    expect(report.results.summary.stop - report.results.summary.start).to.equal(1500);
  });

  it("say why a test failed in its failure line, and a parent failed by its subtest so", () => {
    expect(named("TestFail")?.message).to.equal("ok_test.go:6: want 1, got 2");
    expect(named("TestSub/b")?.message).to.equal("ok_test.go:10: b broke");
    expect(named("TestSub")?.message).to.equal("a subtest failed");
  });

  it("report a package that did not build as its compiler's errors", () => {
    expect(named("example.com/gt/broken")?.message).to.equal(
      'broken/b.go:3:23: cannot use "s" (untyped string constant) as int value in return statement'
    );
  });

  it("are refused where a line is not an event", () => {
    expect(() => toGoTestReport('{"Action":"pass"}\nnot json\n')).to.throw("line 2");
  });
});
