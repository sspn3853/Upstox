const assert = require("assert");
const axios = require("axios");
const tokenManager = require("../tokenManager");
const Trade = require("../models/Trade");
const profitBooking = require("../profitBooking");

const originalTableName = Trade.tableName;
const originalGet = axios.get;
const originalGetAccessToken = tokenManager.getAccessToken;

async function run() {
  Trade.tableName = "position_recovery_test";
  profitBooking.activePositions.clear();
  await Trade.clearAll();

  await Trade.create({
    orderId: "RECOVERY-OPEN-1",
    instrument: "NSE_EQ|TEST",
    trading_symbol: "TEST",
    exchange: "NSE",
    side: "BUY",
    quantity: 10,
    requested_quantity: 10,
    filled_qty: 3,
    entry_price: 100,
    target_points: 10,
    stop_loss_points: 5,
    status: "CLOSED",
    profit_booking_status: "MONITORING",
    profit_booked: false
  });

  await profitBooking.restoreActivePositions();
  assert.strictEqual(profitBooking.activePositions.has("RECOVERY-OPEN-1"), true);
  assert.strictEqual(profitBooking.activePositions.get("RECOVERY-OPEN-1").orderQuantity, 3);

  await Trade.updateOne(
    { orderId: "RECOVERY-OPEN-1" },
    { profit_booking_status: "BOOKED", profit_booked: true }
  );
  profitBooking.activePositions.clear();
  await profitBooking.restoreActivePositions();
  assert.strictEqual(profitBooking.activePositions.has("RECOVERY-OPEN-1"), false);

  const manualTrade = await Trade.create({
    orderId: "MANUAL-CLOSE-1",
    instrument: "NSE_FO|TEST",
    trading_symbol: "TEST FUT",
    exchange: "NFO",
    side: "BUY",
    quantity: 3,
    requested_quantity: 3,
    filled_qty: 3,
    entry_price: 100,
    status: "OPEN",
    profit_booking_status: "MONITORING"
  });
  await profitBooking.registerPosition(manualTrade);

  let brokerPositionRequests = 0;
  tokenManager.getAccessToken = () => "test-access-token";
  axios.get = async (url) => {
    assert.strictEqual(url, "https://api.upstox.com/v2/portfolio/short-term-positions");
    brokerPositionRequests++;
    return { data: { data: [] } };
  };

  await profitBooking.checkAndBookProfits();

  const manuallyClosed = profitBooking.activePositions.get("MANUAL-CLOSE-1");
  assert.strictEqual(brokerPositionRequests, 1);
  assert.strictEqual(manuallyClosed.status, "BOOKED");
  assert.strictEqual(manuallyClosed.exitReason, "MANUAL");
  const manualTradeRecord = await Trade.findOne({ orderId: "MANUAL-CLOSE-1" });
  assert.strictEqual(manualTradeRecord.exit_reason, "MANUAL");
  assert.strictEqual(manualTradeRecord.status, "CLOSED");
  await profitBooking.checkAndBookProfits();
  assert.strictEqual(brokerPositionRequests, 1, "booked positions should not trigger further broker polling");

  const unavailableTrade = await Trade.create({
    orderId: "UNAVAILABLE-LTP-1",
    instrument: "NSE_FO|UNAVAILABLE",
    trading_symbol: "UNAVAILABLE FUT",
    exchange: "NFO",
    side: "BUY",
    quantity: 2,
    requested_quantity: 2,
    filled_qty: 2,
    entry_price: 100,
    target_points: 10,
    stop_loss_points: 5,
    status: "OPEN",
    profit_booking_status: "MONITORING"
  });
  await profitBooking.registerPosition(unavailableTrade);

  let ltpRequests = 0;
  axios.get = async (url) => {
    if (url.includes("short-term-positions")) {
      return {
        data: {
          data: [{
            instrument_token: "NSE_FO|UNAVAILABLE",
            trading_symbol: "UNAVAILABLE FUT",
            quantity: 2
          }]
        }
      };
    }

    ltpRequests++;
    return { data: { data: {} } };
  };

  await profitBooking.checkAndBookProfits();
  await profitBooking.checkAndBookProfits();

  assert.strictEqual(ltpRequests, 1, "an unavailable instrument should not be queried repeatedly");
  assert.strictEqual(
    profitBooking.activePositions.get("UNAVAILABLE-LTP-1").ltpUnavailable,
    true
  );
  assert.strictEqual(
    (await Trade.findOne({ orderId: "UNAVAILABLE-LTP-1" })).ltp_unavailable,
    true
  );
}

run()
  .then(() => console.log("position recovery test passed"))
  .catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    profitBooking.activePositions.clear();
    await Trade.clearAll();
    Trade.tableName = originalTableName;
    axios.get = originalGet;
    tokenManager.getAccessToken = originalGetAccessToken;
  });