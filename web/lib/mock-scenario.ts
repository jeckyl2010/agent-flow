import type { SimulationEvent } from './agent-types'
import { STRESS_SCENARIOS, type StressLevel } from './stress-test-scenario'

// ─── Stress Test Support ─────────────────────────────────────────────────────
// Add ?stress=light|medium|heavy|extreme to the URL to load a stress scenario.
// This replaces the normal mock scenario for profiling purposes.

function getStressLevel(): StressLevel | null {
  if (typeof window === 'undefined') return null
  const params = new URLSearchParams(window.location.search)
  const level = params.get('stress')
  if (level && level in STRESS_SCENARIOS) return level as StressLevel
  return null
}

const stressLevel = getStressLevel()
if (stressLevel) {
  // eslint-disable-next-line no-console
  console.log(`[stress-test] Loading ${stressLevel} stress scenario...`)
}

// ─── Rich Mock Scenario ──────────────────────────────────────────────────────
// Demonstrates a full agent session: user prompt → research → parallel subagents
// → implementation → testing with error recovery → completion

const NORMAL_MOCK_SCENARIO: SimulationEvent[] = [
  // ── Agent Spawn & User Prompt ─────────────────────────────────────────────
  { time: 0.0, type: 'agent_spawn', payload: { name: 'orchestrator', isMain: true, task: 'Waiting for instructions...' } },
  { time: 0.2, type: 'message', payload: { agent: 'orchestrator', role: 'user', content: 'Refactor the payment system to support Stripe and PayPal, add webhook handling, and write integration tests' } },
  { time: 0.4, type: 'context_update', payload: { agent: 'orchestrator', tokens: 19_900, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 0, reasoning: 0, subagentResults: 0 } } },
  { time: 1.0, type: 'message', payload: { agent: 'orchestrator', role: 'thinking', content: 'This is a multi-part task: refactor payments, add Stripe + PayPal, webhooks, and tests. I should start by understanding the existing payment code before planning the implementation.' } },
  { time: 2.5, type: 'message', payload: { agent: 'orchestrator', content: 'I\'ll analyze the codebase and plan the payment system refactoring. Let me start by understanding the current structure.' } },
  { time: 3.0, type: 'context_update', payload: { agent: 'orchestrator', tokens: 20_700, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 0, reasoning: 800, subagentResults: 0 } } },

  // ── Phase 1: Codebase Exploration ─────────────────────────────────────────
  { time: 4.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Glob', args: 'src/**/*.ts', inputData: { pattern: 'src/**/*.ts' } } },
  { time: 4.3, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Glob', result: '47 files matched', tokenCost: 500 } },
  { time: 4.3, type: 'context_update', payload: { agent: 'orchestrator', tokens: 21_900, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 500, reasoning: 1500, subagentResults: 0 } } },

  { time: 4.5, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Read', args: 'src/services/payment.ts', inputData: { file_path: 'src/services/payment.ts' } } },
  { time: 4.8, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Read', result: 'payment.ts — 234 lines, legacy payment processor with direct Stripe v2 API calls', tokenCost: 3500, discovery: { type: 'file', label: 'src/services/payment.ts', content: 'Legacy processor, 234 lines\nDirect Stripe v2 calls (outdated)\nNo PayPal support' } } },

  { time: 5.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Read', args: 'src/routes/checkout.ts', inputData: { file_path: 'src/routes/checkout.ts' } } },
  { time: 5.3, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Read', result: 'checkout.ts — 89 lines, Express routes for /checkout and /payment-status', tokenCost: 1800 } },

  { time: 5.5, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Grep', args: '"stripe|paypal|payment" --type ts', inputData: { pattern: 'stripe|paypal|payment', type: 'ts' } } },
  { time: 5.8, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Grep', result: '28 matches in 9 files — concentrated in services/ and routes/', tokenCost: 700, discovery: { type: 'pattern', label: 'Payment references', content: '28 matches across 9 files\nConcentrated in services/ and routes/\nNo webhook handling found' } } },
  { time: 6.0, type: 'context_update', payload: { agent: 'orchestrator', tokens: 29_200, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 6500, reasoning: 2800, subagentResults: 0 } } },

  // ── Phase 2: Planning (thinking — deciding on approach) ───────────────────
  { time: 8.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'TodoWrite', args: 'planning implementation', inputData: {
    todos: [
      { content: 'Analyze existing payment code', status: 'completed', activeForm: 'Analyzing existing payment code' },
      { content: 'Research Stripe & PayPal APIs', status: 'in_progress', activeForm: 'Researching Stripe & PayPal APIs' },
      { content: 'Create payment gateway abstraction', status: 'pending', activeForm: 'Creating payment gateway abstraction' },
      { content: 'Implement Stripe adapter', status: 'pending', activeForm: 'Implementing Stripe adapter' },
      { content: 'Implement PayPal adapter', status: 'pending', activeForm: 'Implementing PayPal adapter' },
      { content: 'Add webhook handling', status: 'pending', activeForm: 'Adding webhook handling' },
      { content: 'Write integration tests', status: 'pending', activeForm: 'Writing integration tests' },
      { content: 'Run tests and verify', status: 'pending', activeForm: 'Running tests and verifying' },
    ]
  } } },
  { time: 8.2, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'TodoWrite', result: 'Todos updated — 8 items', tokenCost: 80 } },

  // ── Phase 3: Parallel Research via Subagents (thinking — planning delegation)
  { time: 9.7, type: 'message', payload: { agent: 'orchestrator', content: 'Dispatching agents for parallel research and schema analysis...' } },
  { time: 9.9, type: 'subagent_dispatch', payload: { parent: 'orchestrator', child: 'explore-agent', task: 'Deep-dive into payment flow and DB schema' } },
  { time: 9.9, type: 'subagent_dispatch', payload: { parent: 'orchestrator', child: 'research-agent', task: 'Research Stripe & PayPal API patterns' } },
  { time: 10.2, type: 'agent_spawn', payload: { name: 'explore-agent', parent: 'orchestrator', task: 'Analyze payment flow and database schema', model: 'claude-opus-5-6', fork: true } },
  { time: 10.2, type: 'agent_spawn', payload: { name: 'research-agent', parent: 'orchestrator', task: 'Research Stripe & PayPal integration patterns', model: 'claude-haiku-4-5', autoCompactWindow: 150_000 } },
  { time: 10.5, type: 'context_update', payload: { agent: 'explore-agent', tokens: 1800, breakdown: { systemPrompt: 1400, userMessages: 400, toolResults: 0, reasoning: 0, subagentResults: 0 } } },
  { time: 10.5, type: 'context_update', payload: { agent: 'research-agent', tokens: 1800, breakdown: { systemPrompt: 1400, userMessages: 400, toolResults: 0, reasoning: 0, subagentResults: 0 } } },

  // explore-agent: reads model file (1.5s initial thinking)
  { time: 12.0, type: 'tool_call_start', payload: { agent: 'explore-agent', tool: 'Read', args: 'src/models/payment.model.ts', inputData: { file_path: 'src/models/payment.model.ts' } } },
  { time: 12.3, type: 'tool_call_end', payload: { agent: 'explore-agent', tool: 'Read', result: 'Prisma schema: Payment { id, amount, currency, status, provider, customerId, metadata }', tokenCost: 1200, discovery: { type: 'code', label: 'Payment Model', content: 'Payment { id, amount, currency,\n  status, provider, customerId }' } } },

  // explore-agent: reads config (immediate)
  { time: 12.5, type: 'tool_call_start', payload: { agent: 'explore-agent', tool: 'Read', args: 'src/config/environment.ts', inputData: { file_path: 'src/config/environment.ts' } } },
  { time: 12.8, type: 'tool_call_end', payload: { agent: 'explore-agent', tool: 'Read', result: 'Environment config: DATABASE_URL, STRIPE_KEY (v2), no PayPal keys configured', tokenCost: 800 } },

  // explore-agent: grep for error handling (immediate)
  { time: 13.0, type: 'tool_call_start', payload: { agent: 'explore-agent', tool: 'Grep', args: '"catch|error|throw" src/services/', inputData: { pattern: 'catch|error|throw', path: 'src/services/' } } },
  { time: 13.3, type: 'tool_call_end', payload: { agent: 'explore-agent', tool: 'Grep', result: '15 matches — minimal error handling, no retry logic', tokenCost: 500, discovery: { type: 'finding', label: 'Weak error handling', content: 'No retry logic in payment flow\nGeneric catch blocks only\nNo idempotency keys' } } },
  { time: 13.5, type: 'context_update', payload: { agent: 'explore-agent', tokens: 6500, breakdown: { systemPrompt: 1400, userMessages: 400, toolResults: 2500, reasoning: 2200, subagentResults: 0 } } },
  { time: 14.0, type: 'subagent_return', payload: { child: 'explore-agent', parent: 'orchestrator', summary: 'Legacy Stripe v2 direct calls, Prisma Payment model, weak error handling, no webhooks' } },
  { time: 14.0, type: 'agent_complete', payload: { name: 'explore-agent' } },

  // research-agent: web search (1.5s initial thinking — slow: network)
  { time: 12.5, type: 'tool_call_start', payload: { agent: 'research-agent', tool: 'WebSearch', args: 'Stripe PaymentIntents Node.js TypeScript 2026', inputData: { query: 'Stripe PaymentIntents Node.js TypeScript 2026' } } },
  { time: 15.0, type: 'tool_call_end', payload: { agent: 'research-agent', tool: 'WebSearch', result: '12 results — Stripe PaymentIntents is the recommended API', tokenCost: 2500 } },

  // research-agent: fetches Stripe docs (immediate — slow: network)
  { time: 15.2, type: 'tool_call_start', payload: { agent: 'research-agent', tool: 'WebFetch', args: 'stripe.com/docs/payments/accept-a-payment', inputData: { url: 'https://stripe.com/docs/payments/accept-a-payment', prompt: 'Extract key steps for PaymentIntents implementation' } } },
  { time: 18.2, type: 'tool_call_end', payload: { agent: 'research-agent', tool: 'WebFetch', result: 'PaymentIntents flow: 1) Create intent, 2) Confirm client-side, 3) Handle webhooks for async events', tokenCost: 4000 } },

  // research-agent: second search for PayPal (immediate — slow: network)
  { time: 20.0, type: 'tool_call_start', payload: { agent: 'research-agent', tool: 'WebSearch', args: 'PayPal Orders API v2 Node.js SDK', inputData: { query: 'PayPal Orders API v2 Node.js SDK 2026' } } },
  { time: 20.85, type: 'tool_call_end', payload: { agent: 'research-agent', tool: 'WebSearch', result: '8 results — PayPal Checkout Server SDK with Orders API v2', tokenCost: 2000 } },
  { time: 21.0, type: 'context_update', payload: { agent: 'research-agent', tokens: 12000, breakdown: { systemPrompt: 1400, userMessages: 400, toolResults: 8500, reasoning: 1700, subagentResults: 0 } } },
  { time: 21.5, type: 'subagent_return', payload: { child: 'research-agent', parent: 'orchestrator', summary: 'Stripe PaymentIntents + webhooks, PayPal Orders API v2, both have Node.js SDKs' } },
  { time: 21.5, type: 'agent_complete', payload: { name: 'research-agent' } },

  // ── Phase 4: Implementation (thinking — planning implementation) ──────────
  { time: 22.0, type: 'context_update', payload: { agent: 'orchestrator', tokens: 42_700, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 6500, reasoning: 6300, subagentResults: 10000 } } },
  { time: 22.5, type: 'message', payload: { agent: 'orchestrator', role: 'thinking', content: 'Both agents returned. I\'ll use the strategy pattern — a PaymentGateway with adapters for Stripe (PaymentIntents) and PayPal (Orders API v2). Need to install SDKs first, then write the abstraction layer.' } },
  { time: 23.5, type: 'message', payload: { agent: 'orchestrator', content: 'Research complete. Installing dependencies and implementing the payment gateway...' } },

  // Install dependencies (slow: real process)
  { time: 24.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', args: 'npm install stripe @paypal/checkout-server-sdk', inputData: { command: 'npm install stripe @paypal/checkout-server-sdk', description: 'Install Stripe and PayPal SDKs' } } },
  { time: 29.0, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', result: 'added 23 packages in 4.2s\n+ stripe@14.2.0\n+ @paypal/checkout-server-sdk@2.0.1', tokenCost: 300 } },

  // Write Stripe adapter (immediate)
  { time: 29.2, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Write', args: 'src/services/stripe-adapter.ts', inputData: { file_path: 'src/services/stripe-adapter.ts' } } },
  { time: 29.5, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Write', result: 'Created src/services/stripe-adapter.ts — 94 lines', tokenCost: 250, discovery: { type: 'code', label: 'NEW: stripe-adapter.ts', content: 'createPayment()\ncapturePayment()\nrefundPayment()\nverifyWebhook()' } } },

  // Write PayPal adapter (immediate)
  { time: 29.7, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Write', args: 'src/services/paypal-adapter.ts', inputData: { file_path: 'src/services/paypal-adapter.ts' } } },
  { time: 30.0, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Write', result: 'Created src/services/paypal-adapter.ts — 78 lines', tokenCost: 220 } },

  // Write unified gateway (immediate)
  { time: 30.2, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Write', args: 'src/services/payment-gateway.ts', inputData: { file_path: 'src/services/payment-gateway.ts' } } },
  { time: 30.5, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Write', result: 'Created src/services/payment-gateway.ts — 112 lines, strategy pattern with retry logic', tokenCost: 300, discovery: { type: 'code', label: 'NEW: payment-gateway.ts', content: 'Strategy pattern: IPaymentAdapter\nRetry with exponential backoff\nIdempotency key support' } } },

  // Refactor existing payment service (immediate)
  { time: 30.7, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Edit', args: 'src/services/payment.ts', inputData: { file_path: 'src/services/payment.ts', old_string: 'const stripe = require("stripe")(STRIPE_KEY)', new_string: 'import { PaymentGateway } from "./payment-gateway"' } } },
  { time: 31.0, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Edit', result: 'Refactored payment.ts — replaced direct Stripe calls with PaymentGateway', tokenCost: 350 } },

  // Write webhook handler (immediate)
  { time: 31.2, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Write', args: 'src/webhooks/stripe-webhook.ts', inputData: { file_path: 'src/webhooks/stripe-webhook.ts' } } },
  { time: 31.5, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Write', result: 'Created stripe-webhook.ts — 67 lines, handles payment_intent.succeeded/failed/canceled', tokenCost: 200 } },

  // Edit routes to add webhook endpoints (immediate)
  { time: 31.7, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Edit', args: 'src/routes/checkout.ts', inputData: { file_path: 'src/routes/checkout.ts', old_string: "router.post('/checkout')", new_string: "router.post('/checkout')\nrouter.post('/webhooks/stripe', stripeWebhook)\nrouter.post('/webhooks/paypal', paypalWebhook)" } } },
  { time: 32.0, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Edit', result: 'Added webhook routes to checkout.ts', tokenCost: 180 } },

  { time: 32.2, type: 'context_update', payload: { agent: 'orchestrator', tokens: 55_700, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 12500, reasoning: 13300, subagentResults: 10000 } } },
  { time: 33.0, type: 'message', payload: { agent: 'orchestrator', content: 'Core implementation done. Dispatching test agent for comprehensive testing...' } },

  // ── Phase 5: Testing ──────────────────────────────────────────────────────
  { time: 33.5, type: 'subagent_dispatch', payload: { parent: 'orchestrator', child: 'test-runner', task: 'Write and run integration tests for payment adapters and webhooks' } },
  { time: 33.8, type: 'agent_spawn', payload: { name: 'test-runner', parent: 'orchestrator', task: 'Write and run payment integration tests' } },
  { time: 34.0, type: 'context_update', payload: { agent: 'test-runner', tokens: 2000, breakdown: { systemPrompt: 1400, userMessages: 600, toolResults: 0, reasoning: 0, subagentResults: 0 } } },

  // Write test files (1.5s initial thinking, then chain immediately)
  { time: 35.5, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Write', args: 'src/__tests__/stripe-adapter.test.ts', inputData: { file_path: 'src/__tests__/stripe-adapter.test.ts' } } },
  { time: 35.8, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Write', result: 'Created stripe-adapter.test.ts — 145 lines, 8 test cases', tokenCost: 350 } },

  { time: 36.0, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Write', args: 'src/__tests__/payment-gateway.test.ts', inputData: { file_path: 'src/__tests__/payment-gateway.test.ts' } } },
  { time: 36.3, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Write', result: 'Created payment-gateway.test.ts — 110 lines, 6 test cases', tokenCost: 280 } },

  { time: 36.5, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Write', args: 'src/__tests__/webhook.test.ts', inputData: { file_path: 'src/__tests__/webhook.test.ts' } } },
  { time: 36.8, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Write', result: 'Created webhook.test.ts — 85 lines, 4 test cases', tokenCost: 220 } },

  // Run tests — first attempt (immediate — slow: real process)
  { time: 37.0, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Bash', args: 'npm test -- --coverage 2>&1 | tail -30', inputData: { command: 'npm test -- --coverage 2>&1 | tail -30', description: 'Run tests with coverage' } } },
  { time: 41.5, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Bash', result: 'FAIL: StripeAdapter > createPayment > should handle API errors\nError: STRIPE_SECRET_KEY is not defined\n\n6 passed, 3 failed', tokenCost: 400, isError: true, errorMessage: 'STRIPE_SECRET_KEY is not defined — 3 tests failed' } },

  // A call auto mode refused before it ran: it did nothing (the bridge mod)
  { time: 41.6, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Bash', args: 'cat ~/.stripe/config.toml', inputData: { command: 'cat ~/.stripe/config.toml', description: 'Look for a Stripe key' } } },
  { time: 41.8, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Bash', result: '[BLOCKED] Auto mode blocked reading credentials outside the project', tokenCost: 0, isError: true, errorMessage: 'Auto mode blocked reading credentials outside the project', blocked: true } },

  // Thinking — analyzing error
  { time: 42.0, type: 'message', payload: { agent: 'test-runner', role: 'thinking', content: 'The failing tests are trying to initialize the real Stripe SDK. I need a test setup file that stubs STRIPE_SECRET_KEY and mocks the SDK clients before any test imports run.' } },
  { time: 43.0, type: 'message', payload: { agent: 'test-runner', content: 'Tests need environment variables. Adding test setup with mocks...' } },

  // Fix: add test setup
  { time: 43.5, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Write', args: 'src/__tests__/setup.ts', inputData: { file_path: 'src/__tests__/setup.ts' } } },
  { time: 43.8, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Write', result: 'Created test setup with mock env vars and SDK stubs', tokenCost: 180 } },

  { time: 44.0, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Edit', args: 'jest.config.ts', inputData: { file_path: 'jest.config.ts', old_string: 'preset: "ts-jest"', new_string: 'preset: "ts-jest",\n  setupFiles: ["./src/__tests__/setup.ts"]' } } },
  { time: 44.3, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Edit', result: 'Updated jest.config.ts with setup file reference', tokenCost: 100 } },

  // Run tests — second attempt (immediate — slow: real process)
  { time: 44.5, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Bash', args: 'npm test -- --coverage 2>&1 | tail -30', inputData: { command: 'npm test -- --coverage 2>&1 | tail -30', description: 'Re-running tests with mock configuration' } } },
  { time: 49.0, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Bash', result: 'FAIL: Webhook > verifySignature > should reject tampered payloads\nExpected: SIGNATURE_MISMATCH\nReceived: INVALID_PAYLOAD\n\n17 passed, 1 failed', tokenCost: 400, isError: true, errorMessage: 'Webhook signature test: expected SIGNATURE_MISMATCH, got INVALID_PAYLOAD' } },

  // Thinking — analyzing second error
  { time: 50.5, type: 'message', payload: { agent: 'test-runner', content: 'One test still failing — webhook signature returns wrong error type. Fixing...' } },

  // Fix: correct error classification
  { time: 51.0, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Edit', args: 'src/webhooks/stripe-webhook.ts', inputData: { file_path: 'src/webhooks/stripe-webhook.ts', old_string: 'throw new Error("INVALID_PAYLOAD")', new_string: 'throw new WebhookError("SIGNATURE_MISMATCH", "Webhook signature verification failed")' } } },
  { time: 51.3, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Edit', result: 'Fixed webhook error classification in stripe-webhook.ts', tokenCost: 120 } },

  // Run tests — third attempt (immediate — slow: real process)
  { time: 51.5, type: 'tool_call_start', payload: { agent: 'test-runner', tool: 'Bash', args: 'npm test -- --coverage 2>&1 | tail -30', inputData: { command: 'npm test -- --coverage 2>&1 | tail -30', description: 'Final test run' } } },
  { time: 56.0, type: 'tool_call_end', payload: { agent: 'test-runner', tool: 'Bash', result: 'Test Suites: 3 passed, 3 total\nTests: 18 passed, 18 total\nCoverage: 91.3% stmts, 87.2% branches', tokenCost: 400, discovery: { type: 'finding', label: 'All 18 tests pass', content: '18/18 tests passing\n91.3% statement coverage\n87.2% branch coverage' } } },

  { time: 56.3, type: 'context_update', payload: { agent: 'test-runner', tokens: 8500, breakdown: { systemPrompt: 1400, userMessages: 600, toolResults: 3500, reasoning: 3000, subagentResults: 0 } } },
  { time: 56.5, type: 'subagent_return', payload: { child: 'test-runner', parent: 'orchestrator', summary: '18 tests passing with 91% coverage, fixed webhook error classification' } },
  { time: 56.5, type: 'agent_complete', payload: { name: 'test-runner' } },

  // ── Phase 6: Final Verification (thinking — deciding on final steps) ──────
  { time: 57.0, type: 'context_update', payload: { agent: 'orchestrator', tokens: 65_700, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 12500, reasoning: 16800, subagentResults: 16500 } } },
  { time: 59.4, type: 'message', payload: { agent: 'orchestrator', content: 'Tests passing. Running type check and final verification...' } },

  { time: 59.6, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', args: 'npx tsc --noEmit 2>&1', inputData: { command: 'npx tsc --noEmit 2>&1', description: 'TypeScript type checking' } } },
  { time: 62.0, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', result: 'No errors found. Build clean.', tokenCost: 200 } },

  { time: 62.2, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'TodoWrite', args: 'marking all complete', inputData: {
    todos: [
      { content: 'Analyze existing payment code', status: 'completed', activeForm: 'Analyzing existing payment code' },
      { content: 'Research Stripe & PayPal APIs', status: 'completed', activeForm: 'Researching Stripe & PayPal APIs' },
      { content: 'Create payment gateway abstraction', status: 'completed', activeForm: 'Creating payment gateway abstraction' },
      { content: 'Implement Stripe adapter', status: 'completed', activeForm: 'Implementing Stripe adapter' },
      { content: 'Implement PayPal adapter', status: 'completed', activeForm: 'Implementing PayPal adapter' },
      { content: 'Add webhook handling', status: 'completed', activeForm: 'Adding webhook handling' },
      { content: 'Write integration tests', status: 'completed', activeForm: 'Writing integration tests' },
      { content: 'Run tests and verify', status: 'completed', activeForm: 'Running tests and verifying' },
    ]
  } } },
  { time: 62.4, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'TodoWrite', result: 'All 8 tasks completed', tokenCost: 80 } },

  { time: 62.7, type: 'context_update', payload: { agent: 'orchestrator', tokens: 67_700, breakdown: { systemPrompt: 19_200, userMessages: 700, toolResults: 12780, reasoning: 18520, subagentResults: 16500 } } },
  { time: 64.0, type: 'message', payload: { agent: 'orchestrator', content: 'Payment system refactored successfully. Created Stripe and PayPal adapters with a unified gateway using the strategy pattern, added webhook handling with signature verification, and all 18 integration tests pass with 91% coverage.' } },
  // The turn ends; the session goes on (the relay says so of a main turn's end)
  { time: 65.0, type: 'agent_idle', payload: { name: 'orchestrator' } },
]

// ── Model requests, as the agent-flow-bridge mod reports them ──────────────
// Each is priced into the agent's spend and drawn as a heartbeat pulse; the cache share grows as
// the conversation's prefix is reused.
const step = (time: number, agent: string, stopReason: string, input: number, output: number, cacheRead: number, cacheWrite: number, effort = 'high', model?: string): SimulationEvent => ({
  time, type: 'model_step',
  payload: {
    agent, model: model ?? (agent === 'orchestrator' ? 'claude-opus-5-6' : 'claude-sonnet-5-6'), effort, stopReason,
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite },
  },
})

const MODEL_STEPS: SimulationEvent[] = [
  // The first request after the resume writes the whole context to the cache again
  step(3.9, 'orchestrator', 'tool_use', 800, 180, 0, 19_100),
  step(5.4, 'orchestrator', 'tool_use', 300, 120, 4600, 900),
  step(7.9, 'orchestrator', 'tool_use', 250, 1400, 9800, 1600),
  step(10.0, 'orchestrator', 'tool_use', 200, 600, 11800, 700),
  // A fork: its first request reads its parent's context from the cache
  step(11.5, 'explore-agent', 'tool_use', 120, 220, 11_800, 1500, 'low', 'claude-opus-5-6'),
  step(12.0, 'research-agent', 'tool_use', 1800, 260, 0, 1500, 'high', 'claude-haiku-4-5'),
  step(13.6, 'explore-agent', 'end_turn', 120, 900, 13_300, 900, 'low', 'claude-opus-5-6'),
  step(17.0, 'research-agent', 'tool_use', 150, 300, 8800, 1200, 'high', 'claude-haiku-4-5'),
  step(21.2, 'research-agent', 'end_turn', 140, 1700, 10500, 600, 'high', 'claude-haiku-4-5'),
  step(22.5, 'orchestrator', 'tool_use', 300, 2600, 21000, 3200, 'xhigh'),
  step(35.0, 'test-runner', 'tool_use', 2100, 400, 0, 1800, 'medium'),
  step(44.0, 'test-runner', 'tool_use', 180, 3200, 9400, 1100, 'medium'),
  step(56.0, 'test-runner', 'end_turn', 160, 700, 13900, 500, 'medium'),
  step(60.0, 'orchestrator', 'tool_use', 280, 300, 44000, 1200, 'xhigh'),
  step(63.8, 'orchestrator', 'end_turn', 240, 2100, 47800, 600, 'xhigh'),
]

// ── What the bridge mod adds on Claude Code 2.1.290 and later ────────────────
// The measured window and rate limits, compactions (a wormhole each, and the log's history), the
// advisor, agents messaging each other, a permission that says why it asks, (2.1.292) a workflow
// script's run of agents, (2.1.299) a finished subagent resumed, and the countdown to idle
// compaction, here at the 50K that CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS sets. On 2.1.304: a resumed
// conversation and what re-caching it cost, a fork, an agent at work in the background after the
// turn ends, reads the tools held read-only, a hook's ask only you can answer, and what each
// compaction's summary cost. On 2.1.319: an MCP call that runs on in the background, and a call
// refused without asking anyone. On 2.1.349 and later: shell commands in the background, one
// moved there at its timeout and a dev server started there, and a document sent with a message.
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const minutesAhead = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

const REVIEWED_FILES = ['src/services/stripe-adapter.ts', 'src/services/paypal-adapter.ts', 'src/services/payment-gateway.ts']
const REVIEW_FINDINGS = ['No issues: errors map to PaymentError', 'Capture has no idempotency key: a retry can charge twice', 'Retries back off as they should']

/** One agent of the review workflow's run: it reads its file, says what it found, and ends. The
 *  last one Claude stops while the run goes on (2.1.333): the gateway's retries were reviewed already */
function reviewAgent(file: string, index: number, start: number): SimulationEvent[] {
  const name = `Review an adapter #${index}`
  const finding = REVIEW_FINDINGS[index - 1]
  const opening: SimulationEvent[] = [
    { time: start, type: 'subagent_dispatch', payload: { parent: 'orchestrator', child: name, task: 'Review an adapter' } },
    { time: start, type: 'agent_spawn', payload: { name, parent: 'orchestrator', task: 'Review an adapter', model: 'claude-haiku-5-5', workflow: { runId: 'wf_7f3a', index } } },
    { time: start + 1.2, type: 'tool_call_start', payload: { agent: name, tool: 'Read', args: file, inputData: { file_path: file } } },
    { time: start + 1.5, type: 'tool_call_end', payload: { agent: name, tool: 'Read', result: `${file}: read`, tokenCost: 900 } },
    step(start + 1.1, name, 'tool_use', 2400, 140, 0, 2000, 'medium', 'claude-haiku-5-5'),
  ]
  if (index === REVIEWED_FILES.length) {
    return [
      ...opening,
      { time: start + 2.6, type: 'subagent_return', payload: { child: name, parent: 'orchestrator', summary: 'Stopped: the gateway was reviewed with the PayPal adapter' } },
      { time: start + 2.6, type: 'agent_complete', payload: { name, endReason: 'stopped' } },
    ]
  }
  return [
    ...opening,
    step(start + 4.6, name, 'end_turn', 1200, 420, 4400, 0, 'medium', 'claude-haiku-5-5'),
    { time: start + 4.8, type: 'subagent_return', payload: { child: name, parent: 'orchestrator', summary: finding } },
    { time: start + 4.8, type: 'agent_complete', payload: { name } },
  ]
}

const BRIDGE_EVENTS: SimulationEvent[] = [
  { time: 0.5, type: 'session_measure', payload: {
    agent: 'orchestrator', contextWindow: 1_000_000, compactThreshold: 835_000, idleCompactMin: 50_000,
    rateLimits: [
      { kind: 'five_hour', percentUsed: 34, resetsAt: minutesAhead(130) },
      { kind: 'seven_day', percentUsed: 61, resetsAt: minutesAhead(3 * 24 * 60) },
    ],
  } },
  // This conversation was resumed after three hours: its cache had lapsed, so its first request
  // writes the context to it again, as Claude Code estimated
  { time: 0.5, type: 'session_resume', payload: { agent: 'orchestrator', source: 'resume', idleSeconds: 3 * 3600 + 12 * 60, contextTokens: 19_900, cacheExpired: true, estimatedUsd: 0.1 } },

  // The fork's measured context: its parent's, which it inherited
  { time: 11.5, type: 'context_update', payload: { agent: 'explore-agent', tokens: 13_640, isMeasured: true } },
  { time: 13.6, type: 'context_update', payload: { agent: 'explore-agent', tokens: 15_220, isMeasured: true } },

  // The session's earlier compactions, from before Agent Flow watched it
  { time: 0.5, type: 'context_compaction', payload: { agent: 'orchestrator', phase: 'end', trigger: 'auto', tokensBefore: 836_412, tokensAfter: 18_904, durationMs: 31_200, at: minutesAgo(190), isHistory: true } },
  { time: 0.5, type: 'context_compaction', payload: { agent: 'orchestrator', phase: 'end', trigger: 'manual', tokensBefore: 412_377, tokensAfter: 21_050, durationMs: 24_800, at: minutesAgo(75), isHistory: true } },
  { time: 0.5, type: 'context_compaction', payload: { agent: 'orchestrator', phase: 'end', trigger: 'idle', tokensBefore: 233_918, tokensAfter: 16_402, durationMs: 22_100, at: minutesAgo(130), isHistory: true } },

  // (2.1.333) The prompt cache as Claude Code keeps it: the switch to extra-high effort missed it,
  // and it says so; then warm for an hour from each request
  { time: 22.6, type: 'session_measure', payload: { agent: 'orchestrator', contextWindow: 1_000_000, compactThreshold: 835_000, idleCompactMin: 50_000, rateLimits: [],
    promptCache: { ttl: 3600, isWarm: true, expiresInS: 3600, lastMissCauses: ['effort_changed'], recacheTokens: 24_200 } } },
  { time: 63.9, type: 'session_measure', payload: { agent: 'orchestrator', contextWindow: 1_000_000, compactThreshold: 835_000, idleCompactMin: 50_000, rateLimits: [],
    promptCache: { ttl: 3600, isWarm: true, expiresInS: 3600, recacheTokens: 48_400 } } },

  // (2.1.335) You start another turn while the docs agent works, and stop it: the Interrupt hook
  // says who stopped it, and the turn's card says so
  { time: 65.4, type: 'message', payload: { agent: 'orchestrator', role: 'user', content: "Also add Adyen: here's their API reference", attachments: [{ type: 'document', mediaType: 'application/pdf' }] } },
  { time: 65.9, type: 'turn_interrupted', payload: { agent: 'orchestrator', source: 'user', reason: 'stop', via: 'terminal' } },
  { time: 66.0, type: 'agent_idle', payload: { name: 'orchestrator' } },

  // The advisor, a tool the API runs itself, weighs in on the plan
  { time: 8.4, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'advisor', args: 'Strategy pattern or one adapter per provider?', inputData: { question: 'Strategy pattern or one adapter per provider?' } } },
  { time: 9.3, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'advisor', result: 'A gateway interface with one adapter per provider: webhooks differ too much to share', tokenCost: 400 } },

  // The research agents compare notes
  { time: 12.9, type: 'agent_message', payload: { from: 'explore-agent', to: 'research-agent', text: 'Heads up: the app still calls Stripe v2 charges directly, and nothing handles webhooks yet' } },
  { time: 14.6, type: 'agent_message', payload: { from: 'research-agent', to: 'explore-agent', text: 'Thanks: PaymentIntents replaces charges, so webhooks become mandatory' } },

  // The Stripe docs fill the research agent's window: it compacts, and jumps
  { time: 18.2, type: 'context_update', payload: { agent: 'research-agent', tokens: 168_400, isMeasured: true } },
  { time: 18.3, type: 'context_compaction', payload: { agent: 'research-agent', phase: 'start', trigger: 'auto', at: minutesAgo(0) } },
  { time: 19.9, type: 'context_compaction', payload: { agent: 'research-agent', phase: 'end', trigger: 'auto', tokensBefore: 168_400, tokensAfter: 9_800, durationMs: 1_600, at: minutesAgo(0),
    usage: { input_tokens: 1_400, output_tokens: 1_900, cache_read_input_tokens: 166_000, cache_creation_input_tokens: 0 }, model: 'claude-haiku-4-5' } },

  // A workflow script reviews each adapter, one Haiku 5.5 agent per file, while the tests are written
  { time: 33.4, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Workflow', args: 'review-adapters', inputData: { name: 'review-adapters' } } },
  ...REVIEWED_FILES.flatMap((file, i) => reviewAgent(file, i + 1, 34.0 + i * 0.6)),
  { time: 42.6, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Workflow', result: '2 adapters reviewed, 1 agent stopped: PayPal capture needs an idempotency key', tokenCost: 300 } },

  // The finding goes back to the research agent, finished long since: it is resumed, the same agent
  { time: 42.9, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'SendMessage', args: 'research-agent: how does PayPal make a capture idempotent?', inputData: { to: 'research-agent', message: 'How does PayPal make a capture idempotent?' } } },
  { time: 43.1, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'SendMessage', result: 'research-agent resumed', tokenCost: 60 } },
  { time: 43.2, type: 'subagent_dispatch', payload: { parent: 'orchestrator', child: 'research-agent', task: 'How does PayPal make a capture idempotent?' } },
  { time: 43.2, type: 'agent_spawn', payload: { name: 'research-agent', parent: 'orchestrator', task: 'Research Stripe & PayPal integration patterns', model: 'claude-haiku-4-5', autoCompactWindow: 150_000, resumed: true } },
  step(43.9, 'research-agent', 'tool_use', 300, 180, 9800, 400, 'high', 'claude-haiku-4-5'),
  { time: 44.1, type: 'tool_call_start', payload: { agent: 'research-agent', tool: 'WebFetch', args: 'developer.paypal.com/docs/api/orders/v2', inputData: { url: 'https://developer.paypal.com/docs/api/orders/v2/' } } },
  { time: 45.3, type: 'tool_call_end', payload: { agent: 'research-agent', tool: 'WebFetch', result: 'Orders v2: a PayPal-Request-Id header makes a request idempotent', tokenCost: 2200 } },
  step(46.0, 'research-agent', 'end_turn', 200, 420, 12_100, 300, 'high', 'claude-haiku-4-5'),
  { time: 46.3, type: 'subagent_return', payload: { child: 'research-agent', parent: 'orchestrator', summary: 'Send a PayPal-Request-Id header with each capture: a retry then returns the first result' } },
  { time: 46.3, type: 'agent_complete', payload: { name: 'research-agent' } },

  // (2.1.319) A preview deploy through an MCP server outlasts two minutes: the call returns and the
  // deploy runs on in the background, its card kept until the task notification brings the result.
  // A force-push is refused at its permission check with nobody asked (denyInsteadOfPrompting)
  { time: 47.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'mcp__staging__deploy_preview', args: 'payments branch', inputData: { branch: 'payments' } } },
  { time: 47.5, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'mcp__staging__deploy_preview', result: 'Moved to the background as task deploy-41', tokenCost: 60, background: true, taskId: 'deploy-41' } },
  { time: 48.4, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', args: 'git push --force origin payments', inputData: { command: 'git push --force origin payments' } } },
  { time: 48.6, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', result: '[BLOCKED] Refused without asking', tokenCost: 0, isError: true, blocked: true, unasked: true, errorMessage: 'Refused without asking: permissions.denyInsteadOfPrompting is on' } },
  // (2.1.349) Shell commands in the background: the dev server is started there and runs all
  // session, which you don't wait on; the integration suite outlasts its timeout and is moved
  // there, its card kept (and the time after the turn counted as a tool's) until its notification
  { time: 48.7, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', args: 'pnpm dev', inputData: { command: 'pnpm dev', run_in_background: true } } },
  { time: 48.8, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', result: 'Command running in background with ID: b9dev', tokenCost: 30, background: true, taskId: 'b9dev', backgroundReason: 'started' } },
  { time: 48.9, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', args: 'pnpm test:integration', inputData: { command: 'pnpm test:integration', timeout: 60000 } } },
  { time: 49.7, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', result: 'Command was moved to the background as b7k2', tokenCost: 40, background: true, taskId: 'b7k2', backgroundReason: 'timeout' } },
  { time: 70.2, type: 'tool_background_end', payload: { agent: 'orchestrator', tool: 'Bash', taskId: 'b7k2', status: 'completed', result: 'Background command "pnpm test:integration" completed (exit code 0)' } },
  // (Code Mode, 2.1.323+) One script counts the TODOs left in the new payment code: its card says
  // "Code" and how many calls it made, and they fly out of it, three Greps at once among them
  { time: 50.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'REPL', toolUseId: 'tu-script-1', args: 'const files = glob("src/payments/**/*.ts") (+2 lines)', inputData: { code: 'const files = glob("src/payments/**/*.ts")\nconst todos = await Promise.all(files.map(f => grep("TODO", f)))\n({ files: files.length, todos: todos.flat().length })' } } },
  { time: 50.3, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Glob', toolUseId: 'repl_d1', script: 'tu-script-1', args: 'src/payments/**/*.ts' } },
  { time: 50.6, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Glob', toolUseId: 'repl_d1', script: 'tu-script-1', result: '3 files', tokenCost: 0 } },
  ...['stripe-adapter', 'paypal-adapter', 'payment-gateway'].flatMap((file, i) => [
    { time: 50.8 + i * 0.1, type: 'tool_call_start' as const, payload: { agent: 'orchestrator', tool: 'Grep', toolUseId: `repl_d${i + 2}`, script: 'tu-script-1', args: `TODO src/payments/${file}.ts` } },
    { time: 51.6 + i * 0.2, type: 'tool_call_end' as const, payload: { agent: 'orchestrator', tool: 'Grep', toolUseId: `repl_d${i + 2}`, script: 'tu-script-1', result: `${i} matches`, tokenCost: 0 } },
  ]),
  { time: 52.4, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'REPL', toolUseId: 'tu-script-1', result: '{ files: 3, todos: 3 }', tokenCost: 40, toolsUsed: ['Glob', 'Grep'] } },
  // (Code Mode's async lane, 2.1.341) A second script starts the end-to-end tests: its REPL call
  // answers with a receipt at once, and the script runs on beside the agent, its card and its call
  // kept, until a Poll brings its settle
  { time: 53.0, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'REPL', toolUseId: 'tu-script-2', args: 'const run = await $`npm run test:e2e` (+1 line)', inputData: { code: 'const run = await $`npm run test:e2e`\n({ passed: run.exitCode === 0 })' } } },
  { time: 53.3, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'REPL', toolUseId: 'tu-script-2', result: '(dispatched #12)', tokenCost: 10, background: true, taskId: 'eval-12' } },
  { time: 53.6, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', toolUseId: 'repl_e1', script: 'tu-script-2', args: 'npm run test:e2e' } },
  { time: 57.6, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', toolUseId: 'repl_e1', script: 'tu-script-2', result: '6 passed', tokenCost: 0 } },
  { time: 58.2, type: 'tool_background_end', payload: { agent: 'orchestrator', tool: 'REPL', toolUseId: 'tu-script-2', taskId: 'eval-12', status: 'completed', result: '{ passed: true }', toolsUsed: ['Bash'] } },
  { time: 66.2, type: 'tool_background_end', payload: { agent: 'orchestrator', tool: 'mcp__staging__deploy_preview', taskId: 'deploy-41', status: 'completed', result: 'Preview live at payments.preview.example.com' } },

  // The schema needs the new providers: a PreToolUse hook asks before any migration runs, and only
  // you can answer it, not auto mode's classifier
  // (2.1.333) The engine says the session waits on you, and on what, until it is busy again
  { time: 56.8, type: 'session_state', payload: { agent: 'orchestrator', status: 'waiting', waitingFor: 'permission prompt' } },
  { time: 58.5, type: 'session_state', payload: { agent: 'orchestrator', status: 'busy' } },
  { time: 56.8, type: 'permission_requested', payload: { agent: 'orchestrator', tool: 'Bash', args: 'npx prisma migrate dev --name payment_providers', message: 'Bash: npx prisma migrate dev --name payment_providers', title: 'Permission needed', why: 'A PreToolUse hook asks: migrations change the shared database · only you can approve it' } },
  { time: 58.6, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Bash', args: 'npx prisma migrate dev --name payment_providers', inputData: { command: 'npx prisma migrate dev --name payment_providers' } } },
  { time: 59.3, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Bash', result: 'Applied migration 20261006_payment_providers', tokenCost: 150 } },

  // A docs agent writes the changelog in the background: it works on after the turn ends, and the
  // time horizon counts that time as the subagent's, not as waiting for you. Its end wakes the main
  // agent, which says so and is idle again
  { time: 60.3, type: 'tool_call_start', payload: { agent: 'orchestrator', tool: 'Agent', args: 'Write the changelog entry', inputData: { description: 'Write the changelog entry', run_in_background: true } } },
  { time: 60.4, type: 'subagent_dispatch', payload: { parent: 'orchestrator', child: 'docs-agent', task: 'Write the changelog entry' } },
  { time: 60.4, type: 'agent_spawn', payload: { name: 'docs-agent', parent: 'orchestrator', task: 'Write the changelog entry', model: 'claude-haiku-5-5', background: true } },
  { time: 60.6, type: 'tool_call_end', payload: { agent: 'orchestrator', tool: 'Agent', result: 'Async agent launched successfully', tokenCost: 40 } },
  // (2.1.329) Its turn's Stop hook lists what it left running: the docs agent, which its own events
  // follow, and the dev server started earlier as a background shell, which you don't wait on
  { time: 63.9, type: 'background_tasks', payload: { agent: 'orchestrator', tasks: [{ type: 'subagent', status: 'running' }, { type: 'shell', status: 'running' }] } },
  step(61.2, 'docs-agent', 'tool_use', 2600, 160, 0, 2200, 'low', 'claude-haiku-5-5'),
  { time: 61.6, type: 'tool_call_start', payload: { agent: 'docs-agent', tool: 'Read', args: 'CHANGELOG.md', inputData: { file_path: 'CHANGELOG.md' } } },
  { time: 61.9, type: 'tool_call_end', payload: { agent: 'docs-agent', tool: 'Read', result: 'CHANGELOG.md: 214 lines', tokenCost: 1400 } },
  step(64.4, 'docs-agent', 'tool_use', 300, 900, 4800, 1500, 'low', 'claude-haiku-5-5'),
  { time: 64.8, type: 'tool_call_start', payload: { agent: 'docs-agent', tool: 'Edit', args: 'CHANGELOG.md', inputData: { file_path: 'CHANGELOG.md', old_string: '## Unreleased', new_string: '## Unreleased\n\n- Payments through Stripe and PayPal, with webhooks' } } },
  { time: 65.3, type: 'tool_call_end', payload: { agent: 'docs-agent', tool: 'Edit', result: 'CHANGELOG.md updated', tokenCost: 120 } },
  step(67.6, 'docs-agent', 'end_turn', 200, 380, 6400, 200, 'low', 'claude-haiku-5-5'),
  { time: 67.8, type: 'subagent_return', payload: { child: 'docs-agent', parent: 'orchestrator', summary: 'Added the Stripe and PayPal entry under Unreleased' } },
  { time: 67.8, type: 'agent_complete', payload: { name: 'docs-agent' } },
  step(68.6, 'orchestrator', 'end_turn', 200, 140, 48_500, 300, 'xhigh'),
  { time: 68.7, type: 'message', payload: { agent: 'orchestrator', content: 'The changelog has its entry too.' } },
  { time: 68.9, type: 'agent_idle', payload: { name: 'orchestrator' } },

  // Left alone, the conversation would compact itself before its prompt cache lapses: the wormhole
  // log counts down to it. You compact it by hand first: the finale
  { time: 71.0, type: 'message', payload: { agent: 'orchestrator', role: 'user', content: '/compact keep the adapter design and the open follow-ups' } },
  { time: 71.3, type: 'context_compaction', payload: { agent: 'orchestrator', phase: 'start', trigger: 'manual', at: minutesAgo(0) } },
  { time: 75.2, type: 'context_compaction', payload: { agent: 'orchestrator', phase: 'end', trigger: 'manual', tokensBefore: 70_100, tokensAfter: 6_100, durationMs: 3_900, at: minutesAgo(0),
    usage: { input_tokens: 2_100, output_tokens: 1_850, cache_read_input_tokens: 68_000, cache_creation_input_tokens: 0 }, model: 'claude-opus-5-6' } },
]

/** The tools that only read: their calls' ends say so, as the bridge mod reports a call whose tool
 *  held its input read-only (2.1.304+) */
const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'])
const markReads = (e: SimulationEvent): SimulationEvent =>
  e.type === 'tool_call_end' && READ_ONLY_TOOLS.has(String(e.payload.tool)) ? { ...e, payload: { ...e.payload, readOnly: true } } : e

const WITH_MODEL_STEPS = [...NORMAL_MOCK_SCENARIO, ...MODEL_STEPS, ...BRIDGE_EVENTS].map(markReads).sort((a, b) => a.time - b.time)

export const MOCK_SCENARIO: SimulationEvent[] = stressLevel
  ? STRESS_SCENARIOS[stressLevel]()
  : WITH_MODEL_STEPS

export const MOCK_DURATION = (MOCK_SCENARIO.at(-1)?.time ?? -10) + 10

/** What the demo shows from a moment of the scenario on, until the next stop */
export interface TourStop {
  at: number
  horizon?: boolean
  sky?: boolean
  timeline?: boolean
  wormholeLog?: boolean
}

/**
 * The demo's tour of the views, in step with the scenario: the canvas while agents fan out, the
 * time horizon as they land, the canvas as the research agent is resumed, the sky of all sessions, the timeline through the
 * tests (its resumed mark), the canvas as a Code Mode script fans out its calls, then as the docs agent works in the background past the turn's end,
 * the wormhole log counting down to idle compaction once the main agent is idle again,
 * the canvas for the compaction's wormhole, then the horizon with its mark on the disk and the
 * wormhole log to end. It stops for good at the viewer's first click, scroll or key.
 */
export const DEMO_TOUR: TourStop[] = stressLevel ? [] : [
  { at: 0 },
  { at: 22, horizon: true },
  { at: 31 },
  { at: 38.5, sky: true },
  { at: 45.5, timeline: true },
  { at: 50.2 },
  { at: 53 },
  { at: 69.2, wormholeLog: true },
  { at: 70.6 },
  { at: 78.8, horizon: true },
  { at: 82.5, wormholeLog: true },
]
