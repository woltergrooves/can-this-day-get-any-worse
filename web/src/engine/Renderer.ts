import * as THREE from 'three/webgpu';

export interface RendererInfo {
  renderer: THREE.WebGPURenderer;
  backend: 'webgpu' | 'webgl2';
}

/**
 * Creates the WebGPURenderer. It picks WebGPU when available and silently
 * falls back to its WebGL2 backend otherwise. `?webgl` forces WebGL2.
 */
export async function createRenderer(container: HTMLElement): Promise<RendererInfo> {
  const forceWebGL = new URLSearchParams(location.search).has('webgl');
  const renderer = new THREE.WebGPURenderer({
    antialias: false, // AA handled in post (FXAA) – MSAA + MRT is expensive on mobile
    powerPreference: 'high-performance',
    forceWebGL,
  });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);
  renderer.domElement.id = 'gl';

  await renderer.init();
  const backend = (renderer.backend as any).isWebGPUBackend ? 'webgpu' : 'webgl2';
  const device: GPUDevice | undefined = (renderer.backend as any).device;
  if (device) {
    device.addEventListener('uncapturederror', (e: any) => console.error('[webgpu]', e.error?.message ?? e));
  }
  (renderer as any).onDeviceLost = (info: any) => console.error('[webgpu] device lost', info?.message ?? info);
  return { renderer, backend };
}
