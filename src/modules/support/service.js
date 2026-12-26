'use strict';

// Support assistant: "where is my order?" / "why is it late?"
//
// The model (when an API key is configured) answers ONLY through tools:
// get_order_status, get_rider_location and get_order_timeline. Those
// tools run against the real database and only ever return orders the
// caller is allowed to see, so the assistant cannot invent a status —
// it has nothing else to go on. With no key (or if the LLM call fails)
// the same internal tools produce a deterministic grounded answer.

const { query } = require('../../common/db');
const config = require('../../common/config');
const { validation, notFound } = require('../../common/errors');
const { isUuid } = require('../../common/validate');
const ordersService = require('../orders/service');
const ridersService = require('../riders/service');

// ---------------------------------------------------------------------------
// Delay classification (shared with ops via GET /api/admin/delays)
// ---------------------------------------------------------------------------

const DELAY_THRESHOLDS_MINUTES = {
  placedUnpaid: 10,
  placedUnpaidDetail: 'has been placed but not paid',
  restaurantAccept: 10,
  preparation: 20,
  awaitingRider: 5,
  riderPickup: 10,
  inTransit: 30,
  deliveredLateTotal: 45,
};

function minutesBetween(a, b) {
  if (!a || !b) return null;
  return (new Date(b).getTime() - new Date(a).getTime()) / 60000;
}

function classifyDelay(order, now = new Date()) {
  const ageMin = minutesBetween(order.created_at, now);
  const round = (v) => (v === null || v === undefined ? null : Math.round(v));

  if (order.status === 'CANCELLED') {
    return { is_delayed: false, reason: 'CANCELLED', detail: 'This order was cancelled.', stage_age_minutes: null };
  }
  if (order.status === 'DELIVERED') {
    const late = minutesBetween(order.created_at, order.delivered_at);
    const isLate = late !== null && late > DELAY_THRESHOLDS_MINUTES.deliveredLateTotal;
    return {
      is_delayed: isLate,
      reason: isLate ? 'DELIVERED_LATE' : 'ON_TIME',
      detail: isLate
        ? `It was delivered after ${round(late)} minutes, beyond the ${DELAY_THRESHOLDS_MINUTES.deliveredLateTotal}-minute target.`
        : 'It was delivered within the target time.',
      stage_age_minutes: round(late),
    };
  }

  let stageStart = order.created_at;
  if (order.status === 'ACCEPTED') stageStart = order.accepted_at || order.created_at;
  if (order.status === 'READY') stageStart = order.ready_at || order.created_at;
  if (order.status === 'PICKED_UP') stageStart = order.picked_up_at || order.created_at;
  const stageAge = minutesBetween(stageStart, now);

  let reason = 'ON_TIME';
  let detail = 'This order is moving within the expected time for its stage.';
  if (order.status === 'PLACED') {
    if (order.payment_status !== 'paid' && ageMin > DELAY_THRESHOLDS_MINUTES.placedUnpaid) {
      reason = 'AWAITING_PAYMENT';
      detail = `Payment has not been confirmed after ${round(ageMin)} minutes, so the restaurant cannot accept the order yet.`;
    } else if (ageMin > DELAY_THRESHOLDS_MINUTES.restaurantAccept) {
      reason = 'RESTAURANT_NOT_ACCEPTED';
      detail = `The restaurant has not accepted the order after ${round(ageMin)} minutes.`;
    }
  } else if (order.status === 'ACCEPTED' && stageAge > DELAY_THRESHOLDS_MINUTES.preparation) {
    reason = 'PREPARATION_DELAY';
    detail = `The restaurant accepted the order ${round(stageAge)} minutes ago and it is not marked ready yet, so preparation is taking longer than expected.`;
  } else if (order.status === 'READY' && !order.rider_id && stageAge > DELAY_THRESHOLDS_MINUTES.awaitingRider) {
    reason = 'AWAITING_RIDER';
    detail = `The order has been ready for ${round(stageAge)} minutes but no rider has been assigned yet.`;
  } else if (order.status === 'READY' && order.rider_id && stageAge > DELAY_THRESHOLDS_MINUTES.riderPickup) {
    reason = 'RIDER_TOOK_LONG_TO_PICK_UP';
    detail = `A rider was assigned but the order has been ready for ${round(stageAge)} minutes without being picked up.`;
  } else if (order.status === 'PICKED_UP' && stageAge > DELAY_THRESHOLDS_MINUTES.inTransit) {
    reason = 'IN_TRANSIT_TOO_LONG';
    detail = `The rider picked up the order ${round(stageAge)} minutes ago and delivery is taking longer than expected.`;
  }

  return { is_delayed: reason !== 'ON_TIME', reason, detail, stage_age_minutes: round(stageAge) };
}

async function listDelayedOrders() {
  const res = await query(
    `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at ASC LIMIT 500`
  );
  const delays = [];
  for (const row of res.rows) {
    const delay = classifyDelay(row);
    if (delay.is_delayed) {
      delays.push({ ...ordersService.publicOrder(row), delay });
    }
  }
  return delays;
}

// ---------------------------------------------------------------------------
// Tools. Every tool resolves the order through the caller's permissions.
// ---------------------------------------------------------------------------

async function latestOrderForUser(user) {
  let sql;
  let params;
  if (user.role === 'customer') { sql = 'SELECT * FROM orders WHERE customer_id = $1'; params = [user.id]; }
  else if (user.role === 'restaurant') { sql = 'SELECT * FROM orders WHERE restaurant_id = $1'; params = [user.id]; }
  else if (user.role === 'rider') { sql = 'SELECT * FROM orders WHERE rider_id = $1'; params = [user.id]; }
  else { sql = 'SELECT * FROM orders'; params = []; }
  // Latest still-active order first; otherwise the most recent overall.
  const res = await query(
    `${sql} ORDER BY (status IN ('DELIVERED','CANCELLED')) ASC, created_at DESC LIMIT 1`,
    params
  );
  return res.rows[0] || null;
}

async function resolveOrderForTool(user, requestedId) {
  if (requestedId) {
    const order = await ordersService.getOrderById(requestedId);
    if (!order) return null;
    ordersService.assertCanView(user, order); // throws 403 for other people's orders
    return order;
  }
  return latestOrderForUser(user);
}

async function toolGetOrderStatus(user, args = {}) {
  const order = await resolveOrderForTool(user, args.order_id || args.orderId);
  if (!order) return { found: false, error: 'No order found for this caller.' };
  return {
    found: true,
    ...ordersService.publicOrder(order),
    delay: classifyDelay(order),
  };
}

async function toolGetRiderLocation(user, args = {}) {
  const order = await resolveOrderForTool(user, args.order_id || args.orderId);
  if (!order) return { found: false, error: 'No order found for this caller.' };
  if (!order.rider_id) {
    return { found: true, order_id: order.id, status: order.status, assigned: false, rider_id: null, rider_location: null };
  }
  const loc = await ridersService.getRiderLocation(order.rider_id).catch(() => null);
  return {
    found: true,
    order_id: order.id,
    status: order.status,
    assigned: true,
    rider_id: order.rider_id,
    rider_location: loc && loc.lat !== null ? { lat: loc.lat, lng: loc.lng } : null,
    rider_online: loc ? loc.online : null,
  };
}

async function toolGetOrderTimeline(user, args = {}) {
  const order = await resolveOrderForTool(user, args.order_id || args.orderId);
  if (!order) return { found: false, error: 'No order found for this caller.' };
  return {
    found: true,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    created_at: order.created_at,
    paid_at: order.paid_at || null,
    accepted_at: order.accepted_at || null,
    ready_at: order.ready_at || null,
    picked_up_at: order.picked_up_at || null,
    delivered_at: order.delivered_at || null,
    cancelled_at: order.cancelled_at || null,
    cancellation_reason: order.cancellation_reason || null,
    delay: classifyDelay(order),
  };
}

const TOOLS = {
  get_order_status: toolGetOrderStatus,
  get_rider_location: toolGetRiderLocation,
  get_order_timeline: toolGetOrderTimeline,
};

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'Get the current status, totals and delay classification of an order owned by the caller. Always call this before stating a status.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id, if the caller gave one. Omit to use the caller\'s most recent active order.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rider_location',
      description: 'Get the assigned rider\'s current location and online status for an order, if a rider is assigned.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id, if known.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_timeline',
      description: 'Get the timestamps of every stage of an order (paid, accepted, ready, picked up, delivered) and its delay classification.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id, if known.' } },
      },
    },
  },
];

async function runTool(user, name, args, usedTools) {
  const fn = TOOLS[name];
  if (!fn) return { error: `Unknown tool ${name}` };
  usedTools.push(name);
  try {
    return await fn(user, args || {});
  } catch (err) {
    // Never leak other people's orders through tool errors.
    return { error: 'Order not found or not accessible to this caller.' };
  }
}

// ---------------------------------------------------------------------------
// Deterministic grounded answer (no LLM key, or LLM unavailable)
// ---------------------------------------------------------------------------

async function buildGroundedAnswer(user, question, requestedOrderId) {
  const usedTools = [];
  const statusTool = await runTool(user, 'get_order_status', { order_id: requestedOrderId }, usedTools);

  if (!statusTool.found) {
    return {
      answer: 'I could not find an order for you yet. Once you place an order, I can tell you exactly where it is.',
      order_id: null, status: null, delay: null, rider_location: null, eta_seconds: null,
      source: 'fallback-tools', tools_used: usedTools,
    };
  }

  const orderId = statusTool.id;
  const riderTool = await runTool(user, 'get_rider_location', { order_id: orderId }, usedTools);
  const timelineTool = await runTool(user, 'get_order_timeline', { order_id: orderId }, usedTools);
  const delay = statusTool.delay || timelineTool.delay || null;
  const riderLocation = riderTool.rider_location || null;

  let etaSeconds = null;
  try {
    const fresh = await ordersService.getOrderById(orderId);
    if (fresh) {
      const snapshot = await require('../orders/track').buildSnapshot(fresh);
      etaSeconds = snapshot.eta_seconds;
    }
  } catch (_) { /* eta is best-effort */ }

  const status = statusTool.status;
  const lines = [];
  const askLate = /late|delay|why|slow|long/i.test(question || '');

  if (askLate && delay) lines.push(`Delay check (${delay.reason}): ${delay.detail}`);
  lines.push(`Current status: ${status}.`);

  if (status === 'PLACED') {
    if (statusTool.payment_status === 'paid') {
      lines.push('Your order has been placed and is waiting for the restaurant to accept it.');
    } else {
      lines.push('Your order has been placed, but payment has not been confirmed yet, so the restaurant cannot accept it until payment succeeds.');
    }
  } else if (status === 'ACCEPTED') {
    lines.push('The restaurant has accepted your order and is preparing it.');
  } else if (status === 'READY') {
    if (riderTool.assigned) lines.push('Your order is ready and a rider has been assigned to pick it up.');
    else lines.push('Your order is ready and is waiting for a rider to be assigned.');
  } else if (status === 'PICKED_UP') {
    lines.push('Your order has been picked up by the rider and is on its way to you.');
  } else if (status === 'DELIVERED') {
    lines.push('Your order has been delivered.');
  } else if (status === 'CANCELLED') {
    lines.push(`This order was cancelled${timelineTool.cancellation_reason ? `: ${timelineTool.cancellation_reason}` : ''}.`);
  }

  if (riderLocation && (status === 'READY' || status === 'PICKED_UP')) {
    lines.push(`Rider location: lat ${Number(riderLocation.lat).toFixed(4)}, lng ${Number(riderLocation.lng).toFixed(4)}${riderTool.rider_online === false ? ' (rider currently offline)' : ''}.`);
  }
  if (etaSeconds !== null && etaSeconds !== undefined && status !== 'DELIVERED' && status !== 'CANCELLED') {
    lines.push(`Estimated time remaining: about ${Math.ceil(etaSeconds / 60)} minute(s).`);
  }
  if (!askLate && delay && delay.is_delayed) {
    lines.push(`Note on timing (${delay.reason}): ${delay.detail}`);
  } else if (!askLate && delay && !delay.is_delayed && (status === 'ACCEPTED' || status === 'READY' || status === 'PICKED_UP')) {
    lines.push('It is not delayed at this stage.');
  }

  return {
    answer: lines.join(' '),
    order_id: orderId,
    status,
    delay,
    rider_location: riderLocation,
    eta_seconds: etaSeconds,
    source: 'fallback-tools',
    tools_used: usedTools,
  };
}

// ---------------------------------------------------------------------------
// LLM loop (OpenAI-compatible chat completions with tool calls)
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = [
  'You are the Tomato Live support assistant.',
  'You must call the provided tools to look up the caller\'s real order before answering.',
  'Never invent or guess an order status, rider location, time or ETA: only state facts that appear in tool results.',
  'If a tool result says no order was found, say so plainly and do not invent one.',
  'Answer "where is my order?" with the status from get_order_status and the rider location from get_rider_location when available.',
  'Answer "why is it late?" using the delay classification from the tools, in plain language.',
  'Keep the answer short and helpful.',
].join(' ');

async function runLlmLoop(user, question, requestedOrderId) {
  const base = (config.openaiBaseUrl || '').replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: requestedOrderId ? `${question} (order_id: ${requestedOrderId})` : question },
  ];
  const usedTools = [];
  let toolResults = [];

  for (let round = 0; round < 4; round += 1) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: config.openaiModel,
        messages,
        tools: TOOL_DEFINITIONS,
        tool_choice: 'auto',
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`LLM request failed (${response.status}): ${text.slice(0, 200)}`);
    }
    const payload = await response.json();
    const message = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
    if (!message) throw new Error('LLM response had no message');

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    messages.push(message);
    if (!toolCalls.length) {
      const content = typeof message.content === 'string' ? message.content.trim() : '';
      if (!content) throw new Error('LLM returned an empty answer');
      // Log successful model calls too. Without this line the only
      // evidence that the model was really called is the response body,
      // and a silent success is indistinguishable from the fallback in
      // the server logs. Never log the prompt, the answer or the key.
      const usage = payload.usage || {};
      console.log(
        `Support LLM answered: model=${config.openaiModel} rounds=${round + 1} `
        + `tools=${usedTools.join(',') || 'none'} `
        + `prompt_tokens=${usage.prompt_tokens ?? 'n/a'} completion_tokens=${usage.completion_tokens ?? 'n/a'}`
      );
      return { content, usedTools, toolResults };
    }

    for (const call of toolCalls) {
      const name = call.function && call.function.name;
      let args = {};
      try { args = JSON.parse((call.function && call.function.arguments) || '{}'); } catch (_) { args = {}; }
      const result = await runTool(user, name, args, usedTools);
      toolResults.push({ tool: name, result });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error('LLM tool loop did not finish');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function extractOrderIdFromQuestion(question) {
  const match = String(question || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return match ? match[0] : null;
}

async function askSupport(user, body = {}) {
  const questionRaw = body.question || body.message || body.query || body.text;
  if (typeof questionRaw !== 'string' || questionRaw.trim() === '') {
    throw validation('question is required');
  }
  const question = questionRaw.trim();
  let requestedOrderId = body.order_id || body.orderId || null;
  if (!requestedOrderId && body.order && typeof body.order === 'object') requestedOrderId = body.order.id || null;
  if (!requestedOrderId) requestedOrderId = extractOrderIdFromQuestion(question);

  if (requestedOrderId) {
    if (!isUuid(String(requestedOrderId))) throw validation('order_id must be a valid id');
    const order = await ordersService.getOrderById(requestedOrderId);
    if (!order) throw notFound('Order not found');
    ordersService.assertCanView(user, order); // 403 for someone else's order
    requestedOrderId = order.id;
  }

  let llmResult = null;
  if (config.openaiApiKey) {
    try {
      llmResult = await runLlmLoop(user, question, requestedOrderId);
    } catch (err) {
      console.error('Support LLM failed, falling back to tools-direct answer:', err.message);
      llmResult = null;
    }
  }

  if (llmResult && llmResult.toolResults.length > 0) {
    // Facts for the structured fields come from the tool results
    // themselves, never from the model's prose.
    const statusTool = llmResult.toolResults.find((t) => t.tool === 'get_order_status' && t.result && t.result.found);
    const riderTool = llmResult.toolResults.find((t) => t.tool === 'get_rider_location' && t.result && t.result.found);
    const fallbackFacts = await buildGroundedAnswer(user, question, requestedOrderId);
    return {
      answer: llmResult.content,
      order_id: statusTool ? statusTool.result.id : fallbackFacts.order_id,
      status: statusTool ? statusTool.result.status : fallbackFacts.status,
      delay: statusTool ? statusTool.result.delay : fallbackFacts.delay,
      rider_location: riderTool ? riderTool.rider_location : fallbackFacts.rider_location,
      eta_seconds: fallbackFacts.eta_seconds,
      source: 'llm-tools',
      tools_used: llmResult.usedTools,
    };
  }

  return buildGroundedAnswer(user, question, requestedOrderId);
}

module.exports = {
  askSupport,
  classifyDelay,
  listDelayedOrders,
  runTool,
  TOOLS,
  TOOL_DEFINITIONS,
  DELAY_THRESHOLDS_MINUTES,
};
