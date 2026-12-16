import test from 'node:test';
import assert from 'node:assert/strict';
import { choosePlans, planId } from '../src/plans.js';

const both = { fp16: {}, q8: {} }, ids = plans => plans.map(planId);

test('a GPU with f16 tries WebGPU first, then the processor, the 8-bit weights last', () => {
  assert.deepEqual(ids(choosePlans({ f16: true }, both)), ['webgpu-fp16', 'wasm-fp16', 'wasm-q8']);
  assert.deepEqual(ids(choosePlans({ f16: false }, both)), ['wasm-fp16', 'wasm-q8']);
  assert.deepEqual(ids(choosePlans(null, { fp16: {} })), ['wasm-fp16']);
});

test('iOS starts on the processor unless the address asks for WebGPU', () => {
  assert.deepEqual(ids(choosePlans({ f16: true }, both, { ios: true })), ['wasm-fp16', 'wasm-q8']);
  assert.deepEqual(ids(choosePlans({ f16: true }, both, { ios: true, device: 'webgpu' })), ['webgpu-fp16']);
});

test('a plan that closed the page before is skipped; when none is left there is nothing to try', () => {
  assert.deepEqual(ids(choosePlans({ f16: true }, both, { avoid: ['webgpu-fp16'] })), ['wasm-fp16', 'wasm-q8']);
  assert.deepEqual(ids(choosePlans(null, both, { ios: true, avoid: ['wasm-fp16'] })), ['wasm-q8']);
  assert.deepEqual(ids(choosePlans(null, both, { avoid: ['wasm-fp16', 'wasm-q8'] })), []);
});

test('address overrides pick the engine or precision and ignore what was avoided', () => {
  assert.deepEqual(ids(choosePlans({ f16: true }, both, { device: 'wasm', avoid: ['wasm-fp16'] })), ['wasm-fp16', 'wasm-q8']);
  assert.deepEqual(ids(choosePlans({ f16: true }, both, { dtype: 'q8' })), ['webgpu-q8', 'wasm-q8']);
  assert.deepEqual(ids(choosePlans(null, both, { device: 'wasm', dtype: 'q8' })), ['wasm-q8']);
});
