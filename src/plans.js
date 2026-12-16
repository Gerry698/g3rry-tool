// Which ways of running the depth network to try on this device, best first. A plan is an engine and a precision:
// WebGPU with half-precision weights (fast, needs shader-f16), WebAssembly with the same weights, and WebAssembly with
// the 8-bit weights (27 MB instead of 50, about two thirds of the memory; depth coarser, so it comes last).
//
// iOS closes a page without warning when it uses too much memory (about 1.5 GB, less on older iPhones), and the browser
// then reloads it; after a few times it shows "A problem repeatedly occurred". Starting the network on an iPhone did
// exactly that (2026-12), on the GPU path, which also needs the larger runtime. There the processor comes first.
// A plan during which the page was closed on this device before (`avoid`, recorded by depth.js) is not tried again.
//
// gpu: { f16 } or null. weights: config.weights. want: { device, dtype } from the page's address (diagnostic overrides,
// which also bypass `avoid`), ios, avoid: plan ids.
export const planId = plan => plan.device + '-' + plan.dtype;

export function choosePlans(gpu, weights, want = {}) {
  let plans = [];
  if (gpu && gpu.f16 && weights.fp16 && (!want.ios || want.device === 'webgpu')) plans.push({ device: 'webgpu', dtype: 'fp16' });
  if (weights.fp16) plans.push({ device: 'wasm', dtype: 'fp16' });
  if (weights.q8) plans.push({ device: 'wasm', dtype: 'q8' });
  const override = !!(want.device || want.dtype);
  if (want.device) plans = plans.filter(plan => plan.device === want.device);
  if (want.dtype && weights[want.dtype]) {
    const seen = new Set();
    plans = plans.map(plan => ({ ...plan, dtype: want.dtype })).filter(plan => !seen.has(planId(plan)) && seen.add(planId(plan)));
  }
  if (!override) plans = plans.filter(plan => !(want.avoid || []).includes(planId(plan)));
  return plans;
}
