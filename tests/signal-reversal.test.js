const assert = require("assert");
const fs = require("fs");
const path = require("path");
const orderService = require("../orderService");
const syncService = require("../syncService");
const Trade = require("../models/Trade");
const profitBooking = require("../profitBooking");

const originalTableName = Trade.tableName;
const originalPlaceOrder = orderService.placeOrder;
const originalSyncSpecificOrder = syncService.syncSpecificOrder;
const testTableFile = path.join(__dirname, "..", "data", "tables", "signal_reversal_test.json");
const placedOrders = [];

orderService.placeOrder = async (order) => {
  placedOrders.push(order);
  return { data: { data: { order_id: `REVERSAL-ORDER-${placedOrders.length}` } } };
};
syncService.syncSpecificOrder = async (orderId) => ({
  orderId,
  status: "CLOSED",
  filled_qty: 3
});

const { handleWebhook } = require("../webhookController");

function createResponse() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    }
  };
}

async function addPosition(orderId, side) {
  const trade = await Trade.create({
    orderId,
    instrument: "TEST|CONTRACT",
    trading_symbol: "TEST CONTRACT",
    exchange: "NFO",
    side,
    quantity: 3,
    requested_quantity: 3,
    filled_qty: 3,
    entry_price: 100,
    status: "OPEN",
    profit_booking_status: "MONITORING"
  });
  await profitBooking.registerPosition(trade);
}

async function run() {
  Trade.tableName = "signal_reversal_test";
  profitBooking.activePositions.clear();
  await Trade.clearAll();

  await addPosition("REVERSAL-BUY-1", "BUY");
  const response = createResponse();
  await handleWebhook({
    body: {
      TS: "TEST CONTRACT",
      TT: "SELL",
      Q: 2,
      TP: 15,
      SL: 8
    }
  }, response);

  assert.strictEqual(response.statusCode, 200);
  assert.strictEqual(placedOrders.length, 2, "reverse signal should close then open");
  assert.strictEqual(placedOrders[0].transaction_type, "SELL");
  assert.strictEqual(placedOrders[0].quantity, 3, "close should use the current position quantity");
  assert.strictEqual(placedOrders[0].skipProfitBooking, true);
  assert.strictEqual(placedOrders[1].transaction_type, "SELL");
  assert.strictEqual(placedOrders[1].quantity, 2, "new position should use signal quantity");
  assert.strictEqual(placedOrders[1].target_points, 15);
  assert.strictEqual(placedOrders[1].stop_loss_points, 8);

  await addPosition("SAME-SIDE-BUY-1", "BUY");
  const sameSideResponse = createResponse();
  await handleWebhook({
    body: {
      TS: "TEST CONTRACT",
      TT: "BUY",
      Q: 4
    }
  }, sameSideResponse);

  assert.strictEqual(sameSideResponse.statusCode, 200);
  assert.strictEqual(placedOrders.length, 2, "same-side signal should not add to the position");
}

run()
  .then(() => console.log("signal reversal test passed"))
  .catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    profitBooking.activePositions.clear();
    await Trade.clearAll();
    if (fs.existsSync(testTableFile)) fs.unlinkSync(testTableFile);
    Trade.tableName = originalTableName;
    orderService.placeOrder = originalPlaceOrder;
    syncService.syncSpecificOrder = originalSyncSpecificOrder;
  });
