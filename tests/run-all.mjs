// npm test — runs every unit test and prints a pass/fail table.
const suites = ['./morse.test.mjs', './rs16.test.mjs', './backend.test.mjs', './soundfile.test.mjs'];
let failed = 0;
for (const s of suites) {
  const results = await (await import(s)).run();
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(62)} ${r.detail}`);
  }
}
console.log(failed ? `\n${failed} test(s) failed` : '\nAll tests passed');
process.exit(failed ? 1 : 0);
