const assert = require("assert");
const {
  startDailyInstrumentSync,
  stopDailyInstrumentSync
} = require("../instrumentStore");

async function run() {
  let syncCalls = 0;
  const timer = startDailyInstrumentSync(async () => {
    syncCalls += 1;
    return true;
  }, 5);

  assert.ok(timer, "daily sync scheduler should return a timer");
  await new Promise((resolve) => setTimeout(resolve, 30));
  stopDailyInstrumentSync();

  assert.ok(syncCalls >= 1, "daily scheduler should run the instrument sync callback");
  console.log("instrument sync scheduler test passed");
}

run().catch((error) => {
  stopDailyInstrumentSync();
  console.error(error.stack || error.message);
  process.exitCode = 1;
});