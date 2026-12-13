const axios = require("axios");
const { getAccessToken } = require("./tokenManager");
const Trade = require("./models/Trade");

const MAX_LTP_STALE_MS = Number(process.env.MAX_LTP_STALE_MS || 30000);

// ==============================
// 📊 ACTIVE POSITION TRACKER
// ==============================
const activePositions = new Map(); // key: orderId, value: position data

// ==============================
// 🎯 REGISTER POSITION FOR MONITORING
// ==============================
async function registerPosition(trade) {
  try {
    if (!trade || !trade.orderId) {
      console.log("⚠️ Invalid trade for registration");
      return;
    }

    const tradingSymbol = trade.trading_symbol || trade.instrument;
    const configuredTargetPoints = Number(trade.target_points);
    const configuredStopLossPoints = Number(trade.stop_loss_points);
    const targetPoints = Number.isFinite(configuredTargetPoints) && configuredTargetPoints > 0
      ? configuredTargetPoints
      : null;
    const stopLossPoints = Number.isFinite(configuredStopLossPoints) && configuredStopLossPoints > 0
      ? configuredStopLossPoints
      : null;

    const entryPrice = Number(
      trade.entry_price || trade.avg_price || trade.price
    );
    const requestedQuantity = Number(trade.requested_quantity || trade.quantity);
    const filledQuantity = Number(trade.filled_qty);
    const monitoredQuantity = Number.isFinite(filledQuantity) && filledQuantity > 0
      ? Math.min(filledQuantity, requestedQuantity)
      : requestedQuantity;
    
    // ✅ VALIDATION: Entry price must be valid positive number
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
      console.log(`⚠️ Invalid entry price ${entryPrice} for ${trade.instrument}, skipping registration`);
      return;
    }

    // Calculate target price based on side when TP is available
    let targetPrice = null;
    if (targetPoints !== null) {
      if (trade.side === "BUY") {
        targetPrice = entryPrice + targetPoints;
      } else {
        targetPrice = entryPrice - targetPoints;
      }
    }

    // Normalize for safety
    if (targetPrice !== null) targetPrice = Number(targetPrice);
    if (targetPrice !== null && !Number.isFinite(targetPrice)) {
      console.error(`❌ Target price is not a finite number for ${trade.orderId}`);
      return;
    }

    // ✅ Validate target price is also valid
    if (targetPrice !== null && (!Number.isFinite(targetPrice) || targetPrice <= 0)) {
      console.error(`❌ Invalid target price calculated: ${targetPrice}`);
      return;
    }

    const stopLossPrice = stopLossPoints === null
      ? null
      : trade.side === "BUY"
        ? entryPrice - stopLossPoints
        : entryPrice + stopLossPoints;

    if (stopLossPrice !== null && (!Number.isFinite(stopLossPrice) || stopLossPrice <= 0)) {
      console.error(`❌ Invalid stop-loss price calculated: ${stopLossPrice}`);
      return;
    }

    const positionData = {
      orderId: trade.orderId,
      instrument: trade.instrument,
      tradingSymbol,
      exchange: trade.exchange,
      side: trade.side,
      quantity: monitoredQuantity,
      orderQuantity: monitoredQuantity,
      entryPrice: entryPrice,
      targetPrice: targetPrice,
      targetPoints: targetPoints,
      stopLossPrice,
      stopLossPoints,
      ltpUnavailable: trade.ltp_unavailable === true,
      lastLtpAt: null,
      registeredAt: new Date(),
      status: "MONITORING", // MONITORING, BOOKED, FAILED
      tradeId: trade._id
    };

    activePositions.set(trade.orderId, positionData);

    await Trade.updateOne(
      { orderId: trade.orderId },
      {
        entry_price: entryPrice,
        target_price: targetPrice,
        target_points: targetPoints,
        stop_loss_price: stopLossPrice,
        stop_loss_points: stopLossPoints
      }
    );

    console.log(`
    ✅ POSITION REGISTERED FOR PROFIT BOOKING
    ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    📍 Order ID: ${trade.orderId}
    🏷️  Instrument: ${trade.instrument}
    💰 Entry Price: ${entryPrice}
    🎯 Target Price: ${targetPrice}
    📈 Points: ${targetPoints}
    🔄 Side: ${trade.side}
    📦 Quantity: ${positionData.quantity}
    `);

  } catch (err) {
    console.error("❌ Error registering position:", err.message);
  }
}

// ==============================
// 📡 FETCH CURRENT LTP (WITH TIMEOUT & VALIDATION)
// ==============================
async function getLTP(instrumentToken, exchange) {
  try {
    const token = getAccessToken();
    
    if (!token) {
      console.error("❌ No access token for LTP fetch");
      return { ltp: null, instrumentUnavailable: false };
    }

    // ✅ Handle instrument_key format: could be "NSE_EQ|INE731H01025" or "INE731H01025"
    let key = String(instrumentToken || "").trim();
    if (!key) {
      return { ltp: null, instrumentUnavailable: true };
    }

    if (!key.includes(":") && !key.includes("|")) {
      // If it's just the ISIN code, prepend exchange
      key = `${exchange}_EQ|${key}`;
    }

    console.log(`📍 Fetching LTP for: ${key}`);

    const res = await axios.get(
      `https://api.upstox.com/v2/market-quote/ltp`,
      {
        params: {
          mode: "LTP",
          instrument_key: key
        },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json"
        },
        timeout: 5000
      }
    );

    const quotes = res.data?.data;
    if (!quotes || typeof quotes !== "object" || Object.keys(quotes).length === 0) {
      return { ltp: null, instrumentUnavailable: true };
    }

    const ltpData = Object.values(quotes)[0];
    const ltp = Number(ltpData?.last_price);
    if (!Number.isFinite(ltp) || ltp <= 0) {
      return { ltp: null, instrumentUnavailable: true };
    }

    console.log(`💹 LTP: ${ltp}`);
    return { ltp, instrumentUnavailable: false };
  } catch (err) {
    console.error("❌ LTP Fetch Error:", err.response?.data?.errors || err.message);
    return {
      ltp: null,
      instrumentUnavailable: err.response?.status === 400
    };
  }
}

// ==============================
// ✅ BOOK PROFIT (PLACE CLOSING ORDER)
// ==============================
async function bookProfit(position, exitReason = "TP") {
  try {
    console.log(`\n🎬 ATTEMPTING TO BOOK PROFIT FOR ${position.orderId}`);

    const { placeOrder } = require("./orderService");

    // Opposite transaction type
    const closingTxnType = position.side === "BUY" ? "SELL" : "BUY";

    // Create closing order payload
    const closingOrder = {
      TS: position.tradingSymbol,
      quantity: position.orderQuantity,
      transaction_type: closingTxnType,
      order_type: "MARKET",
      product: "NRML",
      validity: "DAY",
      skipProfitBooking: true
    };

    console.log("🚀 Closing Order Payload:", closingOrder);

    // Place closing order
    await placeOrder(closingOrder);

    // Update position status
    position.status = "BOOKED";
    position.bookedAt = new Date();
    activePositions.set(position.orderId, position);

    // Update trade in database
    await Trade.updateOne(
      { orderId: position.orderId },
      {
        status: "CLOSED",
        profit_booking_status: "BOOKED",
        target_price: position.targetPrice,
        stop_loss_price: position.stopLossPrice,
        pnl: exitReason === "SL"
          ? -position.stopLossPoints
          : exitReason === "TP"
            ? position.targetPoints
            : null,
        exit_time: new Date(),
        profit_booked: exitReason === "TP",
        exit_reason: exitReason
      }
    );

    // Emit to frontend
    if (global.io) {
      global.io.emit("profit_booked", {
        orderId: position.orderId,
        instrument: position.instrument,
        entryPrice: position.entryPrice,
        targetPrice: position.targetPrice,
        points: position.targetPoints,
        exitReason,
        side: position.side,
        quantity: position.quantity
      });
    }

    console.log(`
    ✅ PROFIT BOOKED SUCCESSFULLY!
    ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    📍 Order ID: ${position.orderId}
    🏷️  Instrument: ${position.instrument}
    💰 Entry Price: ${position.entryPrice}
    🎯 Target Price: ${position.targetPrice}
    📈 Profit Points: ${position.targetPoints}
    `);

  } catch (err) {
    console.error("❌ Error booking profit:", err.message);
    position.status = "FAILED";
    activePositions.set(position.orderId, position);
  }
}

async function restoreActivePositions() {
  const trades = await Trade.find({
    profit_booking_status: "MONITORING",
    profit_booked: { $ne: true }
  });

  for (const trade of trades) {
    if (!activePositions.has(trade.orderId)) {
      await registerPosition(trade);
    }
  }

  return trades.length;
}

function normalizeInstrument(value) {
  return String(value || "").trim().toUpperCase().replace(/[\s:_|.-]/g, "");
}

function getBrokerPositionQuantity(position) {
  const quantity = Number(position.net_quantity ?? position.quantity);
  if (!Number.isFinite(quantity)) {
    throw new Error("Broker position is missing a valid net quantity");
  }
  return quantity;
}

async function reconcileBrokerPositions() {
  const { fetchBrokerPositions } = require("./positionService");
  const brokerPositions = await fetchBrokerPositions();
  const quantitiesByInstrument = new Map();

  for (const brokerPosition of brokerPositions) {
    const instrument = normalizeInstrument(
      brokerPosition.instrument_token || brokerPosition.instrument_key
    );
    const symbol = normalizeInstrument(brokerPosition.trading_symbol);
    const quantity = getBrokerPositionQuantity(brokerPosition);

    if (!instrument && !symbol) {
      if (quantity !== 0) {
        throw new Error("Broker returned a non-zero position without an instrument identifier");
      }
      continue;
    }

    for (const key of [instrument, symbol].filter(Boolean)) {
      quantitiesByInstrument.set(
        key,
        (quantitiesByInstrument.get(key) || 0) + quantity
      );
    }
  }

  for (const [orderId, position] of activePositions) {
    if (position.status !== "MONITORING") continue;

    const keys = [
      normalizeInstrument(position.instrument),
      normalizeInstrument(position.tradingSymbol)
    ].filter(Boolean);
    const matchedQuantity = keys
      .map((key) => quantitiesByInstrument.get(key))
      .find((quantity) => quantity !== undefined);
    const brokerQuantity = matchedQuantity === undefined ? 0 : matchedQuantity;
    const expectedSign = position.side === "BUY" ? 1 : -1;
    const remainingQuantity = Math.max(0, brokerQuantity * expectedSign);

    if (remainingQuantity === 0) {
      position.status = "BOOKED";
      position.exitReason = "MANUAL";
      position.bookedAt = new Date();
      activePositions.set(orderId, position);

      await Trade.updateOne(
        { orderId },
        {
          status: "CLOSED",
          profit_booking_status: "BOOKED",
          pnl: null,
          exit_time: position.bookedAt,
          profit_booked: false,
          exit_reason: "MANUAL"
        }
      );

      if (global.io) {
        global.io.emit("profit_booked", {
          orderId,
          instrument: position.instrument,
          entryPrice: position.entryPrice,
          targetPrice: position.targetPrice,
          points: null,
          exitReason: "MANUAL",
          side: position.side,
          quantity: position.quantity
        });
      }

      console.log(`✅ Broker position is flat; stopped monitoring ${orderId} (manual close)`);
      continue;
    }

    if (remainingQuantity < position.orderQuantity) {
      position.orderQuantity = remainingQuantity;
      position.quantity = remainingQuantity;
      activePositions.set(orderId, position);
    }
  }
}

// ==============================
// 🔍 CHECK ALL POSITIONS (MAIN MONITORING LOOP)
// ==============================
let isProfitCheckRunning = false;

async function checkAndBookProfits() {
  if (isProfitCheckRunning) return;
  isProfitCheckRunning = true;

  try {
    const monitoringPositions = Array.from(activePositions.values())
      .filter((position) => position.status === "MONITORING");

    if (monitoringPositions.length === 0) {
      return; // No active positions
    }

    try {
      await reconcileBrokerPositions();
    } catch (err) {
      console.error("❌ Broker position reconciliation failed; skipping exits this cycle:", err.message);
      return;
    }

    console.log(`\n📊 CHECKING ${monitoringPositions.length} ACTIVE POSITION(S)...`);

    for (const [orderId, position] of activePositions) {
      try {
        // ✅ VALIDATION: Check position data integrity
        if (!position || !position.instrument || !position.exchange || !position.side) {
          console.error(`❌ Invalid position data for ${orderId}`);
          position.status = "FAILED";
          activePositions.set(orderId, position);
          continue;
        }

        // Skip if already booked or failed
        if (position.status !== "MONITORING") {
          continue;
        }

        if (position.ltpUnavailable) {
          continue;
        }

        // Fetch current LTP
        const ltpResult = await getLTP(position.instrument, position.exchange);
        const currentLTP = ltpResult.ltp;

        if (!currentLTP || currentLTP <= 0) {
          if (ltpResult.instrumentUnavailable) {
            position.ltpUnavailable = true;
            activePositions.set(orderId, position);
            await Trade.updateOne({ orderId }, { ltp_unavailable: true });
            console.error(`❌ Instrument unavailable for LTP; disabled quote tracking for ${orderId}`);
            continue;
          }

          const now = Date.now();
          const lastLtpAt = position.lastLtpAt || position.registeredAt.getTime();
          const staleForMs = now - lastLtpAt;
          console.log(`⚠️  Could not fetch valid LTP for ${position.instrument}`);

          const hasUnconfiguredExit = position.targetPoints === null || position.stopLossPoints === null;
          if (!hasUnconfiguredExit && staleForMs >= MAX_LTP_STALE_MS) {
            console.error(`❌ LTP stale for ${staleForMs}ms; forcing market exit for ${position.orderId}`);
            position.status = "BOOKING";
            activePositions.set(position.orderId, position);
            await bookProfit(position, "LTP_UNAVAILABLE");
          }

          continue;
        }

        position.lastLtpAt = Date.now();
        activePositions.set(position.orderId, position);

        console.log(`
        📍 ${position.instrument}
        💹 Current LTP: ${currentLTP}
        🎯 Target Price: ${position.targetPrice}
        💰 Entry Price: ${position.entryPrice}
        🔄 Side: ${position.side}
        `);

        // Check if target is reached
        let exitReason = null;

        const targetHit = position.targetPrice !== null && (position.side === "BUY"
          ? currentLTP >= position.targetPrice
          : currentLTP <= position.targetPrice);
        const stopLossHit = position.stopLossPrice !== null && (position.side === "BUY"
          ? currentLTP <= position.stopLossPrice
          : currentLTP >= position.stopLossPrice);

        if (stopLossHit) {
          exitReason = "SL";
          console.log(`🛑 ${position.side} STOP LOSS HIT at ${currentLTP}`);
        } else if (targetHit) {
          exitReason = "TP";
          console.log(`✅ BUY TARGET HIT! LTP (${currentLTP}) >= Target (${position.targetPrice})`);
        }

        if (exitReason) {
          console.log(`✅ ${exitReason} exit threshold reached for ${position.orderId}`);
        }

        // ✅ RACE CONDITION FIX: Mark as BOOKING to prevent double-booking
        if (exitReason && position.status === "MONITORING") {
          position.status = "BOOKING";
          activePositions.set(position.orderId, position);
          await bookProfit(position, exitReason);
        }

      } catch (err) {
        console.error(`❌ Error processing position ${orderId}:`, err.message);
      }
    }

  } catch (err) {
    console.error("❌ Error in checkAndBookProfits:", err.message);
  } finally {
    isProfitCheckRunning = false;
  }
}

// ==============================
// ⏰ START MONITORING LOOP
// ==============================
let monitoringInterval = null;

function startProfitBooking(interval = 5000) {
  if (monitoringInterval) {
    console.log("⚠️  Profit booking already running");
    return;
  }

  console.log(`🟢 PROFIT BOOKING STARTED (Checking every ${interval}ms)`);

  restoreActivePositions().catch((err) => {
    console.error("❌ Failed to restore monitored positions:", err.message);
  });

  monitoringInterval = setInterval(() => {
    checkAndBookProfits();
  }, interval);
}

// ==============================
// 🛑 STOP MONITORING LOOP
// ==============================
function stopProfitBooking() {
  if (monitoringInterval) {
    clearInterval(monitoringInterval);
    monitoringInterval = null;
    console.log("🔴 PROFIT BOOKING STOPPED");
  }
}

// ==============================
// 📊 GET MONITORING STATUS
// ==============================
function getMonitoringStatus() {
  return {
    isActive: monitoringInterval !== null,
    activePositions: activePositions.size,
    positions: Array.from(activePositions.values())
  };
}

// ==============================
// 🗑️ CLEAR BOOKED POSITIONS (MEMORY LEAK FIX)
// ==============================
function clearBookedPositions() {
  let cleared = 0;
  const now = Date.now();
  const RETENTION_TIME = 3600000; // 1 hour
  
  for (const [orderId, position] of activePositions) {
    if (position.status !== "MONITORING") {
      // Keep failed/booked positions for 1 hour for debugging
      const posTime = position.bookedAt || position.registeredAt;
      if (posTime instanceof Date) {
        const age = now - posTime.getTime();
        if (age > RETENTION_TIME) {
          activePositions.delete(orderId);
          cleared++;
        }
      }
    }
  }

  if (cleared > 0) {
    console.log(`🗑️  Cleaned up ${cleared} old completed positions (Memory: ${activePositions.size} active)`);
  }
  return cleared;
}

// ==============================
// ⏰ CLEANUP TIMER (Run every 30 minutes - MEMORY LEAK FIX)
// ==============================
let cleanupTimer = null;

function startCleanupTimer() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    clearBookedPositions();
  }, 1800000); // 30 minutes
  console.log("🧹 Position cleanup timer started");
}

function stopCleanupTimer() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
    console.log("🧹 Position cleanup timer stopped");
  }
}

function normalizeSignalSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function isSameInstrument(signalSymbol, position) {
  const { findInstrument } = require("./instrumentStore");
  const signalInstrument = findInstrument(signalSymbol)?.instrument_key;
  const positionInstrument = findInstrument(position.tradingSymbol)?.instrument_key;

  if (signalInstrument && positionInstrument) {
    return signalInstrument === positionInstrument;
  }

  return normalizeSignalSymbol(signalSymbol) === normalizeSignalSymbol(position.tradingSymbol);
}

async function preparePositionForSignal(order) {
  const signalSide = String(order?.transaction_type || "").trim().toUpperCase();
  if (!["BUY", "SELL"].includes(signalSide)) {
    throw new Error("Cannot prepare an active position for an invalid signal side");
  }

  const matchingPositions = Array.from(activePositions.entries())
    .filter(([, position]) =>
      ["MONITORING", "BOOKING"].includes(position.status) &&
      isSameInstrument(order.TS, position)
    );

  if (matchingPositions.some(([, position]) => position.status === "BOOKING")) {
    throw new Error(`An exit is already in progress for ${order.TS}`);
  }

  const sameSidePosition = matchingPositions.find(([, position]) => position.side === signalSide);
  if (sameSidePosition) return "SAME_SIDE";

  const oppositePositions = matchingPositions.filter(([, position]) => position.side !== signalSide);
  if (oppositePositions.length === 0) return "NO_POSITION";

  const { placeOrder } = require("./orderService");
  const { syncSpecificOrder } = require("./syncService");

  for (const [orderId, position] of oppositePositions) {
    position.status = "BOOKING";
    activePositions.set(orderId, position);

    try {
      const closeOrder = {
        TS: position.tradingSymbol,
        quantity: position.orderQuantity,
        transaction_type: position.side === "BUY" ? "SELL" : "BUY",
        order_type: "MARKET",
        product: "NRML",
        validity: "DAY",
        skipProfitBooking: true,
        bypassDuplicateOrderChecks: true
      };
      const result = await placeOrder(closeOrder);
      const closeOrderId = result?.data?.data?.order_id || result?.data?.order_id;

      if (!closeOrderId) {
        throw new Error(`Broker did not return an order ID while closing ${orderId}`);
      }

      let closeFilled = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const syncedOrder = await syncSpecificOrder(closeOrderId);
        const filledQuantity = Number(syncedOrder?.filled_qty);
        if (
          syncedOrder?.status === "CLOSED" &&
          Number.isFinite(filledQuantity) &&
          filledQuantity >= position.orderQuantity
        ) {
          closeFilled = true;
          break;
        }

        if (["CANCELLED", "FAILED"].includes(syncedOrder?.status)) {
          throw new Error(`Closing order ${closeOrderId} ended with status ${syncedOrder.status}`);
        }

        if (attempt < 9) await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      if (!closeFilled) {
        throw new Error(`Closing order ${closeOrderId} did not fill the full position quantity`);
      }

      position.status = "BOOKED";
      position.bookedAt = new Date();
      position.exitReason = "SIGNAL";
      position.exitOrderId = closeOrderId;
      activePositions.set(orderId, position);

      await Trade.updateOne(
        { orderId },
        {
          status: "CLOSED",
          profit_booking_status: "BOOKED",
          target_price: position.targetPrice,
          stop_loss_price: position.stopLossPrice,
          pnl: null,
          exit_time: position.bookedAt,
          profit_booked: false,
          exit_reason: "SIGNAL"
        }
      );

      if (global.io) {
        global.io.emit("profit_booked", {
          orderId,
          instrument: position.instrument,
          entryPrice: position.entryPrice,
          targetPrice: position.targetPrice,
          points: position.targetPoints,
          exitReason: "SIGNAL",
          side: position.side,
          quantity: position.quantity
        });
      }
    } catch (err) {
      position.status = "FAILED";
      activePositions.set(orderId, position);
      await Trade.updateOne(
        { orderId },
        {
          profit_booking_status: "FAILED",
          exit_reason: "SIGNAL_CLOSE_FAILED"
        }
      );
      throw err;
    }
  }

  return "REVERSED";
}

module.exports = {
  registerPosition,
  restoreActivePositions,
  checkAndBookProfits,
  startProfitBooking,
  stopProfitBooking,
  getMonitoringStatus,
  clearBookedPositions,
  startCleanupTimer,
  stopCleanupTimer,
  preparePositionForSignal,
  reconcileBrokerPositions,
  activePositions
};
