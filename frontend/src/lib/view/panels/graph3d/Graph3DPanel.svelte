<script lang="ts">
import { onMount, onDestroy } from "svelte";
import type { Writable } from "svelte/store";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { EnvSnapshot, RuntimeReplica } from "@xln/core/node/api/public/runtime-module";
import { panelBridge } from "../../utils/panelBridge";
import { PerformanceMonitor, type PerfMetrics } from "../../utils/perfMonitor";
import { getXLN, entityPositions } from "#lib/stores/xlnStore.ts";
import { requireTokenDecimals } from "#lib/components/Entity/token-metadata.ts";
import Graph3DViewport from "../../components/Graph3DViewport.svelte";
import { compareStableText } from "#lib/utils/stableSort.ts";
import { activeRuntimeId, runtimeOperations, runtimes, type Runtime } from "#lib/stores/runtimeStore.ts";
import { runtimeControllerHandle } from "#lib/stores/runtimeControllerStore.ts";
import { runtimeView } from "#lib/stores/runtimeViewStore.ts";
import { runtimeGraphLiveFrameCache, watchRuntimeGraphFrameCache } from "#lib/network3d/runtimeGraphFrameCache.ts";
import { runtimeGraphCanonicity, runtimeGraphControlOperations, runtimeGraphScope } from "#lib/stores/network/runtimeGraphControlStore.ts";
import { beginGraphGesture, emptyGraphGestureState, endGraphGesture, type GraphGestureOutcome } from "#lib/network3d/graphSelectionGesture.ts";
import { ImmersiveWalletSurface } from "#lib/network3d/ImmersiveWalletSurface.ts";
import { registerDebugSurface } from "#lib/utils/runtime/debugSurface.ts";
import { networkMachineRuntime, networkMachineRuntimeOperations } from "#lib/stores/network/networkMachineRuntimeStore.ts";
import { networkMachineDemo, networkMachinePresentation, presentationWindow } from "#lib/stores/network/networkMachineDemoStore.ts";
import { fetchDemoNetworkTrail } from "#lib/network3d/timeline/networkTimelineSource.ts";
import { DEMO_STORY, demoChapterHref } from "#lib/network3d/timeline/demoStory.ts";
import { changedAccounts, moneyPicture } from "#lib/network3d/timeline/moneyPicture.ts";
import { activeNetworkMachineCue } from "#lib/network3d/networkMachine.ts";
import { deriveNetworkStepMotion, reachedChain, type NetworkStepMotion } from "#lib/network3d/timeline/networkStepMotion.ts";
import { accountsOfStep, canonicalAccountId, resolveNetworkCueFocus } from "#lib/network3d/timeline/networkCueFocus.ts";
import { mergeRuntimeGraphProjections, requireActionableGraphNodeRuntimeId, type MergedRuntimeGraph, type RuntimeGraphCanonicity, type RuntimeGraphProjection } from "#lib/network3d/runtimeGraphProjection.ts";
import { materializeRuntimeGraphReplicas } from "#lib/network3d/runtimeGraphRender.ts";
import { connectedRuntimeGraphEntityIds, resolveRuntimeGraphLayout, type RuntimeGraphLayoutCache } from "#lib/network3d/runtimeGraphLayout.ts";
import { readGraphPositionOverrides, writeGraphPositionOverride } from "#lib/network3d/graphPositionOverrides.ts";
import { GraphLabelLayer, wordsTexture, type GraphSolid, type LabelLine, type LabelType, type StageWindow } from "#lib/network3d/model/graphLabels.ts";
import { GRAPH_PALETTE } from "#lib/network3d/model/graphPalette.ts";
import {
  buildGraphAvailableRoutes,
  formatGraphDualConnectionAccountInfoFromReplicas,
  formatGraphEntityBalanceInfo,
  formatGraphEntityShortNameFromReplicas,
  formatGraphMempoolTxLabel,
  findGraphReplicaByEntityId,
  getGraphEntityFlag,
  getGraphEntityNameFromGossip,
  getGraphSignerIdForEntity,
  type GraphReplicaLike,
} from "./graph3d-helpers";
import { buildBirdViewSettings, graphRenderQualityFor, readBirdViewSettings, writeBirdViewSettings, type BirdViewSettings } from "./graph3d-settings";
import { createDaylight, createGraphRenderer, detachGraphObject3D, getGraphThemeColors, type GraphRenderer } from "./graph3d-renderer";
import { buildSimpleRadialLayout, createGraphGrid, deriveGraphEntry, getAccountTokenDelta, graphAccountMempoolCount, gridPulse, resolveBankPosition } from "./graph3d-visuals";
import { layOutTable, tableLabels, tablePieces, tablePoints, labelSolids, tableSubject, type JurisdictionView, type TableState } from "./table/graph3d-table";
import { PieceTable, pieceIdOf } from "./table/graph3d-pieces";
import { keepBanksApart } from "./table/graph3d-spacing";
import type { GraphEntityData, GraphEntityProfile, GraphRendererMode, GraphXLNRuntime } from "./graph3d-types";
import { LENS_DEGREES, TABLE_UP, advanceCameraTween, aimAtWindow, currentCameraShot, frameTable, sameShot, shotFromCameraCue, tableSide, viewDirection, type CameraShot, type CameraTween, type Subject } from "./presentation/graph3d-director";
import { computeStageScaleRuler, interpolateGraphReplicas, type StageScaleRuler } from "./presentation/graph3d-tween";
import { buildRuntimeGraphProjections } from "./graph3d-runtime-projections";
import { collectGraphTokenIds } from "./graph3d-actions";
import { MONEY_SIDE, NODE_RADIUS, LONGEST_PART, moneyScale, stageType, stageUnit } from "./graph3d-stage";
import { formatLedgerAmount, rcpanAccountsFromReplicas, reservesByEntity, type RcpanAccountView } from "#lib/network3d/timeline/presentationStage.ts";
export let runtimeFrameEnv: Writable<RuntimeReplica | null>;
export let runtimeFrameHistory: Writable<EnvSnapshot[]>;
export let runtimeFrameTimeIndex: Writable<number>;
export let graphInitSignal: Writable<boolean> | undefined = undefined;
/** Presentation stage: projector-quality renderer, narrated camera, no persisted view state. */
export let presentMode = false;
type Replicas = Map<string, GraphReplicaLike>;
$: initEnabled = graphInitSignal ? $graphInitSignal : true;
$: env = (() => {
  const timeIdx = $runtimeFrameTimeIndex;
  const historyFrames = $runtimeFrameHistory;
  if (timeIdx >= 0 && historyFrames && historyFrames.length > 0) {
    const idx = Math.min(timeIdx, historyFrames.length - 1);
    return historyFrames[idx]; // Historical frame
  }
  return $runtimeFrameEnv; // Live state
})();
let graphPositionOverrides = readGraphPositionOverrides(typeof localStorage === "undefined" ? null : localStorage);
let graphProjections: RuntimeGraphProjection[] = [];
let graphProjectionError = "";
let mergedRuntimeGraph: MergedRuntimeGraph = mergeRuntimeGraphProjections([], $runtimeGraphCanonicity);
let graphReplicaProjection: Replicas = new Map();
let forceLayoutCache: RuntimeGraphLayoutCache | null = null;
$: graphProjections = buildRuntimeGraphProjections({
  runtimeMap: $runtimes,
  activeRuntimeId: $activeRuntimeId,
  controllerRuntimeId: $runtimeControllerHandle.runtimeId,
  scope: $runtimeGraphScope,
  networkState: $networkMachineRuntime,
  liveRemoteFrames: $runtimeGraphLiveFrameCache,
  currentEnv: env ?? null,
});
$: if ($runtimeGraphScope !== "merged" && !graphProjections.some((item) => item.source.runtimeId === $runtimeGraphScope)) {
  runtimeGraphControlOperations.setScope("merged");
}
/** A presentation has its own lens and never rewrites the operator's. */
$: lens = $networkMachinePresentation?.lens ?? $runtimeGraphCanonicity;
$: mergedRuntimeGraph = mergeRuntimeGraphProjections(graphProjections, lens, $runtimeGraphScope);
$: graphReplicaProjection = materializeRuntimeGraphReplicas(mergedRuntimeGraph);
$: graphRuntimeOptions = [
  { value: "merged", label: `Merged (${graphProjections.length})` },
  ...graphProjections.map((projection) => ({
    value: projection.source.runtimeId,
    label: `${projection.source.label} · ${projection.source.adapterKind}`,
  })),
];
$: graphDesyncCount = mergedRuntimeGraph.nodes.filter((node) => node.desynchronized).length + mergedRuntimeGraph.accounts.filter((account) => account.desynchronized).length + mergedRuntimeGraph.jMachines.filter((machine) => machine.desynchronized).length;
let XLN: GraphXLNRuntime | null = null;
const debug = {
  warn: (...args: unknown[]) => console.warn("[Graph3D]", ...args),
  error: (...args: unknown[]) => console.error("[Graph3D]", ...args),
};
const reportGraphInitError = (error: unknown) => {
  debug.error("Graph initialization failed:", error);
};
const settingNumber = (value: unknown, key: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`GRAPH_SETTING_NUMBER_INVALID:${key}`);
  return value;
};
const settingBoolean = (value: unknown, key: string): boolean => {
  if (typeof value !== 'boolean') throw new Error(`GRAPH_SETTING_BOOLEAN_INVALID:${key}`);
  return value;
};
const settingVector = (value: unknown, key: string): { x: number; y: number; z: number } => {
  if (!value || typeof value !== 'object') throw new Error(`GRAPH_SETTING_VECTOR_INVALID:${key}`);
  const record = value as Record<string, unknown>;
  return {
    x: settingNumber(record['x'], `${key}.x`),
    y: settingNumber(record['y'], `${key}.y`),
    z: settingNumber(record['z'], `${key}.z`),
  };
};
/** `portfolioScale` stretches the money of the live network: 5000 is the designed length. */
const settings = { theme: "dark", portfolioScale: 5000, dollarsPerPx: 30000 };
let container: HTMLDivElement;
let scene: THREE.Scene;
let graphWorld: THREE.Group;
let pieces: PieceTable;
let camera: THREE.PerspectiveCamera;
let renderer: GraphRenderer;
let controls: OrbitControls;
const dayLight = createDaylight();
const labelLayer = new GraphLabelLayer();
const raycaster = new THREE.Raycaster();
const TABLE_DEPTH = [1, 20_000] as const; // The nearest and the farthest the camera sees, in table units.
let broadcastEnabled = true;
let banks: GraphEntityData[] = [];
/** What the table shows, or is on its way to show. */
let stage: TableState | null = null;
let solids: GraphSolid[] = [];
/** The only motion there is: from the table on screen to the table of the new frame. The light goes with the camera, the money waits for it. */
let tableTween: { from: Shown; startMs: number; moneyAfterMs: number } | null = null;
type Shown = { replicas: Replicas; fadeOf: TableState["fadeOf"] };
let shown: Shown = { replicas: new Map(), fadeOf: () => 0 };
let shownStepIndex = -1;
/** Another recording is another table: nothing glides from one to the other. */
let shownRecording: unknown = null;
/** Live mode diffs each newly projected network against the one it replaces. */
let liveMotion: { signature: string; projections: RuntimeGraphProjection[]; motion: NetworkStepMotion | null } | null = null;
let cameraTween: CameraTween | null = null;
/** Where the narration last sent the camera; null once a hand has moved it. */
let directedShot: CameraShot | null = null;
let fittedNetwork = "";
let tooltip = { visible: false, x: 0, y: 0, content: "" };
let dualTooltip = { visible: false, x: 0, y: 0, leftContent: "", rightContent: "", leftEntity: "", rightEntity: "" };
const NO_DUAL_TOOLTIP = dualTooltip;
/** Bank or account under the pointer. */
let hoveredId = "";
let drag: { bank: GraphEntityData; plane: THREE.Plane; offset: THREE.Vector3; moved: boolean } | null = null;
let justDragged = false; // Flag to prevent click after drag
let selectedGraphEntityId = "";
let selectedConnectionPair: [string, string] | null = null;
let showAllRcpanInspector = false;
let activeDemoTrail = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("trail")?.trim() || "" : "";
let graphGestureState = emptyGraphGestureState();
let immersiveWalletSurface: ImmersiveWalletSurface | null = null;
function loadBirdViewSettings(): BirdViewSettings {
  return readBirdViewSettings(typeof localStorage === "undefined" ? null : localStorage);
}
function saveBirdViewSettings(wasOpened: boolean = true) {
  if (presentMode) return; // A presentation never rewrites the operator's saved view.
  const nextSettings = buildBirdViewSettings({
    barsMode,
    selectedTokenId,
    viewMode,
    entityMode,
    wasLastOpened: wasOpened,
    rotationX,
    rotationY,
    rotationZ,
    camera:
      camera && controls
        ? {
            position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
            target: { x: controls.target.x, y: controls.target.y, z: controls.target.z },
            zoom: camera.zoom,
          }
        : undefined,
  });
  writeBirdViewSettings(typeof localStorage === "undefined" ? null : localStorage, nextSettings);
}
function saveBankPosition({ id, position }: GraphEntityData) {
  if (isRecorded()) return; // A replay is laid out by its trail.
  try {
    graphPositionOverrides = writeGraphPositionOverride(typeof localStorage === "undefined" ? null : localStorage, id, { x: position.x, y: position.y, z: position.z });
  } catch (err) {
    debug.warn("Failed to save entity position override:", err);
  }
}
async function selectGraphRuntimeScope(nextScope: string): Promise<void> {
  const normalized = runtimeGraphControlOperations.setScope(nextScope);
  if (normalized !== "merged" && $runtimes.has(normalized)) {
    await runtimeOperations.selectRuntime(normalized);
  }
  clearNetwork();
  updateNetworkData();
}
function selectGraphCanonicity(nextPolicy: RuntimeGraphCanonicity): void {
  if ($networkMachinePresentation) networkMachinePresentation.set({ ...$networkMachinePresentation, lens: nextPolicy });
  else runtimeGraphControlOperations.setCanonicity(nextPolicy);
}
$: if (scene && lens) updateNetworkData();
const savedSettings = loadBirdViewSettings();
let barsMode: "close" | "spread" = savedSettings.barsMode;
let selectedTokenId = savedSettings.selectedTokenId;
let viewMode: "2d" | "3d" = savedSettings.viewMode;
let entityMode: "sphere" | "identicon" = savedSettings.entityMode;
let rotationX: number = savedSettings.rotationX; // 0-10000 (0 = stopped, 10000 = fast)
let rotationY: number = savedSettings.rotationY; // 0-10000 (0 = stopped, 10000 = fast)
let rotationZ: number = savedSettings.rotationZ; // 0-10000 (0 = stopped, 10000 = fast)
let rendererMode: GraphRendererMode = "webgl";
/** 2 is the designed size of the words, 1 the designed size of the banks. */
let labelScale: number = 2.0;
let entitySizeMultiplier: number = 1.0;
let forceLayoutEnabled: boolean = true;
let gridSize: number = 2000;
let gridDivisions: number = 3;
let showGrid: boolean = false;
let gridOpacity: number = 0.22;
let gridColor: string = "#1e324a";
let autoRotate: boolean = false;
let autoRotateSpeed: number = 0.5; // RPM
let showFpsOverlay: boolean = false; // Controlled by settings
let cameraTarget: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 };
let gridHelper: THREE.GridHelper | null = null;
/** The step whose final block the grid answers to, and since when. */
let gridPulseStart: { key: string; atMs: number } | null = null;
/** Pieces that the last frame of a motion moved. */
let particleCount = 0;
let stageScaleRuler: StageScaleRuler | null = null;
function getTokenSymbol(tokenId: number): string {
  const tokenInfo = XLN?.getTokenInfo?.(tokenId);
  return tokenInfo?.symbol || `TKN${tokenId}`;
}
function getTokenDecimals(tokenId: number): number {
  return requireTokenDecimals(XLN?.getTokenInfo?.(tokenId)?.decimals, `token:${tokenId}`);
}
const tokenOf = (tokenId: number) => ({ symbol: getTokenSymbol(tokenId), decimals: getTokenDecimals(tokenId) });
/** A recorded chapter is on the table, in the presentation or in the workspace. */
function isRecorded(): boolean {
  return presentMode || Boolean($networkMachineRuntime.selectedStep);
}
let isVRSupported: boolean = false;
let isVRActive: boolean = false;
let graphInitialized = false;
async function initAndSetup() {
  if (graphInitialized) return;
  graphInitialized = true;
  try {
    XLN = await getXLN();
  } catch (err) {
    console.error("[Graph3D] Failed to load XLN runtime:", err);
  }
  isVRSupported = (await navigator.xr?.isSessionSupported("immersive-vr").catch(() => false)) === true;
  await initThreeJS();
  // Store updates that arrived while the scene was being built were skipped (no scene yet);
  // a presentation that opened on its first step would otherwise stay empty until the next.
  updateNetworkData();
}
$: if (initEnabled && !graphInitialized) {
  initAndSetup().catch(reportGraphInitError);
}
function lookAt(target: { x: number; y: number; z: number }): void {
  cameraTarget = target;
  if (!controls) return;
  cameraTween = null;
  directedShot = null;
  controls.target.set(target.x, target.y, target.z);
  controls.update();
  invalidate();
}
onMount(() => {
  if (initEnabled) {
    initAndSetup().catch(reportGraphInitError);
  }
  const handleVRToggle = () => {
    if (isVRActive) {
      exitVR();
    } else {
      enterVR();
    }
  };
  panelBridge.on("vr:toggle", handleVRToggle);
  const handleBroadcastToggle = (event: { enabled: boolean }) => {
    broadcastEnabled = event.enabled;
    updateNetworkData();
  };
  panelBridge.on("broadcast:toggle", handleBroadcastToggle);
  const handleSettingsUpdate = (event: { key: string; value: unknown }) => {
    const { key, value } = event;
    if (key === "gridSize") gridSize = settingNumber(value, key);
    else if (key === "gridDivisions") gridDivisions = settingNumber(value, key);
    else if (key === "gridOpacity") gridOpacity = settingNumber(value, key);
    else if (key === "gridColor") {
      if (typeof value !== 'string') throw new Error('GRAPH_SETTING_STRING_INVALID:gridColor');
      gridColor = value;
    }
    else if (key === "cameraTarget") lookAt(settingVector(value, key));
    else if (key === "entityLabelScale") labelScale = settingNumber(value, key);
    else if (key === "entitySizeMultiplier") entitySizeMultiplier = settingNumber(value, key);
    else if (key === "rendererMode") {
      if (value !== 'webgl' && value !== 'webgpu') throw new Error('GRAPH_SETTING_RENDERER_INVALID');
      rendererMode = value;
    }
    else if (key === "forceLayoutEnabled") forceLayoutEnabled = settingBoolean(value, key);
    else if (key === "autoRotate") autoRotate = settingBoolean(value, key);
    else if (key === "autoRotateSpeed") autoRotateSpeed = settingNumber(value, key);
    else if (key === "showFpsOverlay") showFpsOverlay = settingBoolean(value, key);
    if (["gridSize", "gridDivisions", "gridOpacity", "gridColor"].includes(key)) {
      showGrid = gridOpacity > 0.01;
      recreateGrid();
    }
    updateNetworkData();
  };
  const handleSettingsReset = () => {
    gridSize = 2000;
    gridDivisions = 3;
    gridOpacity = 0.22;
    gridColor = "#1e324a";
    showGrid = false;
    labelScale = 2.0;
    entitySizeMultiplier = 1.0;
    rendererMode = "webgl";
    forceLayoutEnabled = true;
    lookAt({ x: 0, y: 0, z: 0 });
    recreateGrid();
    updateNetworkData();
  };
  const handleCameraFocus = (event: { target: { x: number; y: number; z: number } }) => lookAt(event.target);
  const handleCameraRestore = (event: { position: { x: number; y: number; z: number }; target: { x: number; y: number; z: number } }) => {
    if (!controls || !camera) return;
    const { position, target } = event;
    camera.position.set(position.x, position.y, position.z);
    lookAt(target);
    saveBirdViewSettings();
  };
  panelBridge.on("settings:update", handleSettingsUpdate);
  panelBridge.on("settings:reset", handleSettingsReset);
  panelBridge.on("camera:focus", handleCameraFocus);
  panelBridge.on("camera:restore", handleCameraRestore);
  let updateTimeout: ReturnType<typeof setTimeout> | null = null;
  const debouncedUpdate = () => {
    if (updateTimeout) clearTimeout(updateTimeout);
    updateTimeout = setTimeout(() => {
      updateNetworkData();
      updateTimeout = null;
    }, 16); // ~60fps max update rate
  };
  const unsubscribe1 = runtimeFrameEnv.subscribe(debouncedUpdate);
  const unsubscribe2 = runtimeFrameTimeIndex.subscribe(debouncedUpdate);
  const unsubscribe3 = runtimeFrameHistory.subscribe(debouncedUpdate);
  let stopRemoteGraphWatch = (): void => {};
  const restartRemoteGraphWatch = (runtimeMap: Map<string, Runtime>): void => {
    stopRemoteGraphWatch();
    stopRemoteGraphWatch = watchRuntimeGraphFrameCache(runtimeMap, {
      onApplied: () => {
        graphProjectionError = "";
      },
      onError: (error) => {
        graphProjectionError = error instanceof Error ? error.message : String(error || "Remote graph projection failed");
        console.error("REMOTE_GRAPH_PROJECTION_FAILED", error);
      },
    });
  };
  const unsubscribe4 = runtimes.subscribe((runtimeMap) => {
    debouncedUpdate();
    restartRemoteGraphWatch(runtimeMap);
  });
  const unsubscribe5 = runtimeView.subscribe(debouncedUpdate);
  const unsubscribe6 = runtimeGraphLiveFrameCache.subscribe(debouncedUpdate);
  const unsubscribe7 = networkMachineRuntime.subscribe(debouncedUpdate);
  panelBridge.on("scenario:loaded", updateNetworkData);
  return () => {
    if (updateTimeout) clearTimeout(updateTimeout);
    unsubscribe1();
    unsubscribe2();
    unsubscribe3();
    unsubscribe4();
    unsubscribe5();
    unsubscribe6();
    unsubscribe7();
    stopRemoteGraphWatch();
    panelBridge.off("scenario:loaded", updateNetworkData);
    panelBridge.off("vr:toggle", handleVRToggle);
    panelBridge.off("broadcast:toggle", handleBroadcastToggle);
    panelBridge.off("settings:update", handleSettingsUpdate);
    panelBridge.off("settings:reset", handleSettingsReset);
    panelBridge.off("camera:focus", handleCameraFocus);
    panelBridge.off("camera:restore", handleCameraRestore);
  };
});
const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => fitStage());
onDestroy(() => {
  immersiveWalletSurface?.dispose();
  immersiveWalletSurface = null;
  resizeObserver?.disconnect();
  cancelAnimationFrame(frameRequest);
  renderer?.dispose();
  controls?.dispose();
});
function recreateGrid() {
  if (!scene) return;
  detachGraphObject3D(graphWorld, gridHelper);
  gridHelper = null;
  if (!presentMode && showGrid) {
    gridHelper = createGraphGrid(gridColor, gridOpacity, gridSize, gridDivisions);
    graphWorld.add(gridHelper);
  }
  invalidate();
}
async function initThreeJS() {
  if (renderer || scene || !container) return;
  const quality = graphRenderQualityFor(presentMode);
  const createdRenderer = await createGraphRenderer(rendererMode, { antialias: quality.antialias });
  if (!createdRenderer || !container) {
    console.warn("[Graph3D] Renderer unavailable - skipping 3D init");
    return;
  }
  renderer = createdRenderer;
  renderer.shadowMap.enabled = true;
  renderer.xr.enabled = !navigator.webdriver; // Keep XR off in automation
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, quality.maxPixelRatio));
  scene = new THREE.Scene();
  scene.background = new THREE.Color(getGraphThemeColors(settings.theme).background);
  graphWorld = new THREE.Group();
  graphWorld.name = "xln-graph-world";
  graphWorld.add(dayLight.paper, labelLayer.group);
  pieces = new PieceTable(graphWorld);
  scene.add(graphWorld);
  scene.add(dayLight.lights);
  // A long lens keeps lengths comparable across the table.
  camera = new THREE.PerspectiveCamera(LENS_DEGREES, 1, ...TABLE_DEPTH);
  camera.up.copy(TABLE_UP);
  camera.position.set(0, -200, 200);
  // Canvas pixels have no DOM nodes. Expose only detached rendered IDs, selection
  // and projected positions for observation; never Env, keys, commands or scene objects.
  Object.defineProperty(renderer.domElement, "xlnGraphSnapshot", { get: graphRenderSnapshot });
  container.replaceChildren(renderer.domElement);
  window.__debugScene = scene;
  window.__debugCamera = camera;
  window.__debugRenderer = renderer;
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.05;
  controls.screenSpacePanning = true;
  controls.keys = { LEFT: "", UP: "", RIGHT: "", BOTTOM: "" };
  controls.target.set(cameraTarget.x, cameraTarget.y, cameraTarget.z);
  if (savedSettings.camera && !isRecorded()) {
    const { position, target, zoom } = savedSettings.camera;
    camera.position.set(position.x, position.y, position.z);
    controls.target.set(target.x, target.y, target.z);
    camera.zoom = zoom;
  }
  controls.update();
  controls.addEventListener("change", () => {
    panelBridge.emit("camera:update", {
      position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      target: { x: controls.target.x, y: controls.target.y, z: controls.target.z },
      distance: camera.position.distanceTo(controls.target),
    });
    invalidate();
  });
  // A hand on the camera always wins over a narrated camera move.
  controls.addEventListener("start", () => {
    cameraTween = null;
    directedShot = null;
  });
  controls.addEventListener("end", () => saveBirdViewSettings());
  const { domElement } = renderer;
  domElement.addEventListener("mousedown", onMouseDown);
  domElement.addEventListener("mouseup", () => endDrag());
  domElement.addEventListener("mousemove", onMouseMove);
  domElement.addEventListener("mouseout", () => hover("", null));
  domElement.addEventListener("click", onMouseClick);
  domElement.addEventListener("dblclick", onMouseDoubleClick);
  domElement.addEventListener("touchstart", onTouchStart, { passive: false });
  domElement.addEventListener("touchmove", onTouchMove, { passive: false });
  domElement.addEventListener("touchend", onTouchEnd);
  recreateGrid();
  fitStage();
  resizeObserver?.observe(container);
  if (isVRSupported) setupVRControllers();
}
// ---------------------------------------------------------------------------------------
// Frames. Nothing is drawn while nothing moves.
// ---------------------------------------------------------------------------------------
let frameRequest = 0;
let renderFps = 0;
let frameTime = 0;
const perfMonitor = new PerformanceMonitor((metrics: PerfMetrics) => {
  renderFps = Math.min(metrics.fps, 9999);
  frameTime = metrics.frameTime;
});
function invalidate(): void {
  if (!renderer || frameRequest || renderer.xr.isPresenting) return;
  frameRequest = requestAnimationFrame(renderFrame);
}
// A whole step fits into the second that Play gives it, and into less at a higher speed.
const CAMERA_MS = 600;
const MONEY_MS = 500;
const MONEY_AFTER_CAMERA_MS = 450;
const atSpeed = (ms: number): number => ms / Math.max(1, $networkMachineDemo.speed);
function renderFrame(): void {
  frameRequest = 0;
  perfMonitor.begin();
  const now = performance.now();
  followControllers();
  if (tableTween) {
    const { from, startMs, moneyAfterMs } = tableTween;
    const light = Math.min(1, (now - startMs) / atSpeed(MONEY_MS));
    const money = Math.max(0, (now - startMs - moneyAfterMs) / atSpeed(MONEY_MS));
    if (money >= 1) tableTween = null;
    showTable(money >= 1 ? landed() : {
      replicas: interpolateGraphReplicas(from.replicas, graphReplicaProjection, money),
      fadeOf: (piece) => Math.round((from.fadeOf(piece) + (stage!.fadeOf(piece) - from.fadeOf(piece)) * light) * 10) / 10,
    });
  }
  if (cameraTween && advanceCameraTween(cameraTween, now, camera, controls.target)) cameraTween = null;
  const turning = turnCamera();
  controls.update();
  const appearing = placeLabels(now);
  const pulsing = pulseGrid(now);
  renderer.render(scene, camera);
  perfMonitor.end();
  if (tableTween || cameraTween || turning || drag || appearing || pulsing) invalidate();
}
/** A final block shows on the grid, where the grid is on. */
function pulseGrid(nowMs: number): boolean {
  if (!gridHelper || !gridPulseStart) return false;
  const pulse = gridPulse(nowMs - gridPulseStart.atMs);
  gridHelper.material.color.set(gridColor).lerp(new THREE.Color(GRAPH_PALETTE.ink), pulse);
  gridHelper.material.opacity = gridOpacity + pulse * 0.3;
  return pulse > 0;
}
/** Auto-rotate and the saved rotation speeds: slow turns about the point the camera looks at. */
function turnCamera(): boolean {
  const saved = 0.01 / 10_000; // rad per frame at slider = 1
  const turns: Array<[THREE.Vector3, number]> = [
    [new THREE.Vector3(1, 0, 0), rotationX * saved],
    [new THREE.Vector3(0, 1, 0), rotationY * saved],
    [TABLE_UP, rotationZ * saved + (autoRotate ? (autoRotateSpeed * 2 * Math.PI) / 3600 : 0)],
  ];
  const active = turns.filter(([, angle]) => angle > 0);
  const offset = camera.position.clone().sub(controls.target);
  for (const [axis, angle] of active) offset.applyAxisAngle(axis, angle);
  if (active.length > 0) camera.position.copy(controls.target).add(offset);
  return active.length > 0;
}
const canvasSize = () => ({ width: container.clientWidth || window.innerWidth, height: container.clientHeight || window.innerHeight });
/** The part of the canvas that no caption or control covers. */
function freeWindow(): StageWindow {
  const { width, height } = canvasSize();
  if (presentMode && $presentationWindow) return $presentationWindow;
  return { left: 0, top: presentMode ? 0 : 56, right: width, bottom: height };
}
const labelType = (): LabelType => stageType(canvasSize().width, labelScale / 2, Boolean(stage?.subject));
function placeLabels(nowMs: number): boolean {
  if (isVRActive) {
    labelLayer.placeInRoom((MONEY_SIDE * stageUnit(banks.map((bank) => bank.position))) / 34);
    return false;
  }
  const { width, height } = canvasSize();
  camera.updateMatrixWorld();
  const appearing = labelLayer.place({
    camera, width, height, pixelRatio: renderer.getPixelRatio(), window: freeWindow(), beside: stage?.turned ? -1 : 1, solids, flying: cameraTween !== null,
  }, nowMs);
  const unitPerMinor = stage?.lengthPerMinor.get(selectedTokenId) ?? 0;
  const ruler = computeStageScaleRuler(camera, controls.target, height, unitPerMinor, getTokenDecimals(selectedTokenId), getTokenSymbol(selectedTokenId));
  if (ruler?.label !== stageScaleRuler?.label || ruler?.widthPx !== stageScaleRuler?.widthPx) stageScaleRuler = ruler;
  return appearing;
}
/** The canvas, the caption or the drawer changed size: same table, new place on the screen. */
function fitStage(): void {
  if (!renderer || !container || isVRActive) return;
  const size = canvasSize();
  renderer.setSize(size.width, size.height);
  aimAtWindow(camera, size, freeWindow());
  if (presentMode && stage) {
    directedShot = null;
    updateNetworkData();
    cancelAnimationFrame(frameRequest);
    renderFrame();
  } else invalidate();
}
$: if (presentMode && $presentationWindow) fitStage();
// ---------------------------------------------------------------------------------------
// VR
// ---------------------------------------------------------------------------------------
function setupVRControllers() {
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1.5)]);
  for (let index = 0; index < 2; index += 1) {
    const controller = renderer.xr.getController(index);
    controller.userData["sourceId"] = `xr:${index}`;
    controller.addEventListener("connected", (event) => {
      const inputSource = 'data' in event ? event.data as XRInputSource | undefined : undefined;
      const handedness = inputSource?.handedness || `slot-${index}`;
      const mode = inputSource?.targetRayMode || "unknown";
      controller.userData["sourceId"] = `xr:${mode}:${handedness}`;
      controller.userData["inputSource"] = inputSource ?? null;
      controller.visible = true;
    });
    controller.addEventListener("disconnected", () => {
      const sourceId = String(controller.userData["sourceId"] || `xr:${index}`);
      vrGrabs.delete(sourceId);
      controller.userData["inputSource"] = null;
      controller.visible = false;
    });
    controller.addEventListener("selectstart", onVRSelectStart);
    controller.addEventListener("selectend", onVRSelectEnd);
    const ray = new THREE.Line(geometry.clone(), new THREE.LineBasicMaterial({ color: GRAPH_PALETTE.ink }));
    ray.name = "xln-xr-target-ray";
    controller.add(ray);
    scene.add(controller);
  }
  geometry.dispose();
}
type VRGrab = { bank: GraphEntityData; controller: THREE.Object3D; startPosition: THREE.Vector3; rayDistance: number };
const vrGrabs = new Map<string, VRGrab>();
function onVRSelectStart(event: { target: THREE.Object3D }) {
  const controller = event.target;
  const sourceId = String(controller.userData["sourceId"] || controller.uuid);
  const ray = new THREE.Raycaster();
  ray.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  ray.ray.direction.set(0, 0, -1).applyMatrix4(new THREE.Matrix4().extractRotation(controller.matrixWorld));
  if (immersiveWalletSurface?.select(ray)) return;
  const hit = ray.intersectObjects(pieces.objects("bank"), true)[0];
  const bank = bankById(pieceIdOf(hit?.object));
  if (!hit || !bank) return;
  graphGestureState = beginGraphGesture(graphGestureState, { sourceId, entityId: bank.id, at: performance.now() });
  vrGrabs.set(sourceId, { bank, controller, startPosition: bank.position.clone(), rayDistance: hit.distance });
}
function followControllers(): void {
  for (const { bank, controller, startPosition, rayDistance } of vrGrabs.values()) {
    const direction = new THREE.Vector3(0, 0, -1).applyMatrix4(new THREE.Matrix4().extractRotation(controller.matrixWorld)).normalize();
    const point = new THREE.Vector3().setFromMatrixPosition(controller.matrixWorld).add(direction.multiplyScalar(rayDistance));
    bank.position.copy(graphWorld.worldToLocal(point)).setZ(startPosition.z); // A bank never leaves the table.
  }
  if (vrGrabs.size > 0) redrawTable();
}
function onVRSelectEnd(event: { target: THREE.Object3D }) {
  const controller = event.target;
  const sourceId = String(controller.userData["sourceId"] || controller.uuid);
  const grab = vrGrabs.get(sourceId);
  if (!grab) return;
  vrGrabs.delete(sourceId);
  const moved = grab.bank.position.distanceTo(grab.startPosition) > 0.5;
  const result = endGraphGesture(graphGestureState, { sourceId, entityId: grab.bank.id, at: performance.now(), moved });
  graphGestureState = result.state;
  if (moved) dropBank(grab.bank);
  handleGraphGestureOutcome(result.outcome, grab.bank);
}
/** Graph units become table-sized metres in front of the viewer; in a room y is up. */
function placeWorldInRoom(inRoom: boolean): void {
  graphWorld.scale.setScalar(inRoom ? 0.01 : 1);
  graphWorld.position.set(0, inRoom ? -0.5 : 0, inRoom ? -1 : 0);
  graphWorld.rotation.x = inRoom ? -Math.PI / 2 : 0;
  [camera.near, camera.far] = inRoom ? [0.05, 100] : TABLE_DEPTH; // The headset cuts what is nearer, too.
  dayLight.placeInRoom(inRoom);
  scene.background = inRoom ? null : new THREE.Color(getGraphThemeColors(settings.theme).background); // Transparent = passthrough mode
}
/** What a person sees first in the headset: how to read the model. */
function createWelcomePanel(): THREE.Mesh {
  const { texture, width, height } = wordsTexture([
    { text: "xln: bank accounts on a table", tone: "ink", strong: true },
    { text: "Green blocks are secured money.", tone: "secured" },
    { text: "Empty frames are credit nobody has used.", tone: "quiet" },
    { text: "Red is a dispute or a debt.", tone: "debt" },
    { text: "Payments start in 3 seconds.", tone: "quiet" },
  ], { strong: 34, plain: 26 }, 2);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.2, (1.2 * height) / width), new THREE.MeshBasicMaterial({ map: texture, color: 0xffffff, transparent: true, side: THREE.DoubleSide }));
  mesh.position.set(0, 0.2, -0.8); // In front of user at eye level
  scene.add(mesh);
  return mesh;
}
async function enterVR() {
  if (!renderer || !isVRSupported) {
    debug.error("VR not supported on this device");
    return;
  }
  try {
    if (!navigator.xr) throw new Error('GRAPH_XR_API_UNAVAILABLE');
    const session = await navigator.xr.requestSession("immersive-vr", {
      optionalFeatures: [
        "local-floor",
        "bounded-floor",
        "hand-tracking",
        "layers", // Vision Pro AR passthrough
        "dom-overlay", // Better UI integration
        "anchors", // Physical world anchoring
      ],
      requiredFeatures: [],
      domOverlay: { root: container },
    });
    await renderer.xr.setSession(session);
    isVRActive = true;
    immersiveWalletSurface?.dispose();
    immersiveWalletSurface = new ImmersiveWalletSurface(scene, renderer.xr.getCamera(), (identity, action) => {
      panelBridge.emit("openEntityOperations", { ...identity, action });
    });
    const before = currentCameraShot(camera, controls.target); // The headset moves the camera with the head.
    placeWorldInRoom(true);
    let welcomePanel: THREE.Mesh | null = createWelcomePanel();
    const dismissWelcome = () => {
      detachGraphObject3D(scene, welcomePanel);
      welcomePanel = null;
    };
    setTimeout(dismissWelcome, 10000);
    setTimeout(() => panelBridge.emit("auto-demo:start", {}), 3000);
    renderer.setAnimationLoop(renderFrame);
    session.addEventListener("end", () => {
      isVRActive = false;
      dismissWelcome();
      placeWorldInRoom(false);
      immersiveWalletSurface?.dispose();
      immersiveWalletSurface = null;
      renderer.setAnimationLoop(null);
      directedShot = null;
      moveCamera(before, false);
      fitStage();
    });
  } catch (error) {
    console.error("Failed to enter VR:", error);
    debug.error("VR session failed: " + (error as Error).message);
  }
}
async function exitVR() {
  await renderer?.xr?.getSession()?.end();
}
// ---------------------------------------------------------------------------------------
// The table: banks, accounts, debts and Depositories of the frame on screen.
// ---------------------------------------------------------------------------------------
const bankById = (id: string | null): GraphEntityData | undefined => banks.find((bank) => bank.id === id);
function updateNetworkData() {
  if (!scene || !XLN) return;
  const timeIndex = $runtimeFrameTimeIndex;
  updateSelectedToken();
  if ($networkMachineRuntime.indexes !== shownRecording) {
    shownRecording = $networkMachineRuntime.indexes;
    clearNetwork();
  }
  if (mergedRuntimeGraph.nodes.length === 0) {
    if (timeIndex >= 0) {
      debug.warn(`⚠️ No entity data found at frame ${timeIndex} - clearing network`);
    }
    clearNetwork(); // Proper clear - entities will be recreated on next frame with data
    pieces.show([]);
    invalidate();
    return;
  }
  const pushed = placeBanks();
  if (selectedGraphEntityId && !bankById(selectedGraphEntityId)) selectedGraphEntityId = "";
  const step = $networkMachineRuntime.selectedStepIndex;
  const live = step < 0 && timeIndex < 0;
  const next = Math.abs(step - shownStepIndex) === 1;
  if (shown.replicas.size > 0 && (next || (live && moneyPicture(graphReplicaProjection) !== moneyPicture(shown.replicas)))) {
    tableTween = { from: shown, startMs: performance.now(), moneyAfterMs: 0 };
  } else if (step !== shownStepIndex) tableTween = null;
  shownStepIndex = step;
  noteActivity(currentStepMotion());
  redrawTable();
  if (directCamera(pushed) && tableTween) tableTween.moneyAfterMs = atSpeed(MONEY_AFTER_CAMERA_MS);
}
function noteActivity(motion: NetworkStepMotion | null): void {
  if (!motion || motion.key === gridPulseStart?.key) return;
  gridPulseStart = { key: motion.key, atMs: motion.jFinalized > 0 && broadcastEnabled ? performance.now() : -Infinity };
  const active = new Set(motion.flows.filter(({ kind }) => kind !== "ack").flatMap((flow) => [flow.fromEntityId, flow.toEntityId]));
  for (const bank of banks) if (active.has(bank.id)) bank.lastActivity = Date.now();
}
function clearNetwork() {
  banks = [];
  shown = { replicas: new Map(), fadeOf: () => 0 };
  shownStepIndex = -1;
  tableTween = null;
}
/** The state of the frame on screen, everything the table and its words are made from. */
function tableState(): TableState {
  const unit = stageUnit(banks.map((bank) => bank.position));
  const tokenIds = new Set([selectedTokenId]);
  for (const replica of graphReplicaProjection.values()) {
    for (const account of replica.state?.accounts?.values() ?? []) for (const tokenId of account.state.deltas.keys()) tokenIds.add(tokenId);
    for (const debt of (replica.state as { debts?: Array<{ tokenId: number }> } | null | undefined)?.debts ?? []) tokenIds.add(debt.tokenId);
  }
  const { width, height } = canvasSize();
  const moneyUnit = isRecorded() ? unit : unit * settings.portfolioScale / 5000;
  return {
    banks,
    bankSize: entitySizeMultiplier,
    replicas: graphReplicaProjection,
    jurisdictions: jurisdictionViews(),
    deriveDelta: (delta, isLeft) => XLN!.deriveDelta(delta, isLeft),
    unit,
    lengthPerMinor: moneyScale([...tokenIds].map((tokenId) => ({ tokenId, ...tokenOf(tokenId) })), moneyUnit, isRecorded()),
    longestPart: LONGEST_PART * moneyUnit,
    barsMode,
    reserveToken: selectedTokenId,
    recorded: isRecorded(),
    turned: tableSide(banks.map((bank) => bank.position), width / height).turned,
    ...viewOfStep(),
    marks: marksOnTable(),
  };
}
function jurisdictionViews(): JurisdictionView[] {
  return mergedRuntimeGraph.jMachines.map(({ selected }) => {
    const mempool = (selected.machine as { mempool?: unknown[] } | null)?.mempool ?? [];
    return {
      name: selected.name,
      members: mergedRuntimeGraph.nodes.filter((node) => mergedRuntimeGraph.jMachines.length === 1 || node.selected.jurisdiction === selected.name).map((node) => node.entityId),
      waiting: mempool.map((tx) => formatGraphMempoolTxLabel(tx as Parameters<typeof formatGraphMempoolTxLabel>[0], getTokenDecimals, Number(selected.height || 0) + 1)),
    };
  });
}
const landed = (): Shown => ({ replicas: graphReplicaProjection, fadeOf: stage!.fadeOf });
/** Draws the current state again: after a step, a drag, a selection or a change of settings. */
function redrawTable(): void {
  if (!stage && banks.length === 0) return;
  stage = tableState();
  const table = layOutTable(stage);
  solids = labelSolids(table);
  labelLayer.set(tableLabels(table, tableWords()), labelType(), renderer.getPixelRatio());
  showTable(tableTween ? shown : landed());
  invalidate();
}
function showTable(next: Shown): void {
  shown = next;
  const table = layOutTable({ ...stage!, ...next });
  const changed = pieces.show(tablePieces(table));
  particleCount = tableTween ? pieces.changed : 0;
  if (changed) dayLight.castOver(new THREE.Box3().setFromPoints(tablePoints(table)), stage!.turned);
}
/** True when the money between the banks pushed one of them to another place. */
function placeBanks(): boolean {
  const recorded = isRecorded();
  const nodes = mergedRuntimeGraph.nodes;
  const layout = layoutPositions(recorded);
  const known = new Map(banks.map((bank) => [bank.id, bank]));
  banks = nodes.map((node, index): GraphEntityData => {
    const profile: GraphEntityProfile = {
      entityId: node.entityId,
      metadata: { name: node.selected.label, isHub: node.selected.isHub, ...(node.selected.position ? { position: node.selected.position } : {}) },
    };
    const existing = known.get(node.entityId);
    if (existing) return Object.assign(existing, { profile });
    const replica = findGraphReplicaByEntityId(graphReplicaProjection, node.entityId);
    return {
      id: node.entityId,
      profile,
      isFed: replica?.signerId?.includes("_fed") === true,
      position: resolveBankPosition({
        profile, index, total: nodes.length, replica,
        layoutPosition: layout.get(node.entityId),
        userPosition: recorded ? undefined : graphPositionOverrides.get(node.entityId),
        persistedPosition: recorded ? undefined : $entityPositions.get(node.entityId),
        defaultJurisdiction: env && 'activeJurisdiction' in env ? env.activeJurisdiction || "default" : "default",
        resolveJMachinePosition: (name) => (recorded ? null : env?.state.jReplicas?.get(name)?.position ?? null),
      }),
    };
  });
  return !recorded && spaceBanks();
}
function layoutPositions(recorded: boolean): Map<string, { x: number; y: number; z: number }> {
  if (!forceLayoutEnabled) {
    const peers = new Map(mergedRuntimeGraph.nodes.map((node) => [node.entityId, new Set<string>()]));
    for (const { selected } of mergedRuntimeGraph.accounts) {
      peers.get(selected.leftEntityId)?.add(selected.rightEntityId);
      peers.get(selected.rightEntityId)?.add(selected.leftEntityId);
    }
    return buildSimpleRadialLayout(mergedRuntimeGraph.nodes.map((node) => ({ entityId: node.entityId })), peers, compareStableText);
  }
  forceLayoutCache = resolveRuntimeGraphLayout(mergedRuntimeGraph, recorded ? new Map() : graphPositionOverrides, forceLayoutCache);
  return new Map(Array.from(forceLayoutCache.positions, ([entityId, node]) => [entityId, node.position]));
}
/** No two banks touch, and an account's money fits between its banks. The others stand around the bank with the most accounts. */
function spaceBanks(): boolean {
  const { accounts, state } = layOutTable(tableState());
  const pieceRoom = NODE_RADIUS * 2.2 * state.unit * state.bankSize;
  const moneyRoom = new Map(banks.map(({ id }) => [id, new Map<string, number>()]));
  for (const { left, right, markers, parts } of accounts) {
    const length = Math.max(0, ...markers.map(({ y }) => parts.filter((part) => part.y === y).reduce((sum, part) => sum + part.length, 0)));
    moneyRoom.get(left.id)!.set(right.id, length);
    moneyRoom.get(right.id)!.set(left.id, length);
  }
  return keepBanksApart(
    [...banks].sort((a, b) => moneyRoom.get(b.id)!.size - moneyRoom.get(a.id)!.size),
    (first, second) => pieceRoom + (moneyRoom.get(first)!.get(second) ?? 0),
  );
}
// ---------------------------------------------------------------------------------------
// Step motion: replay and live feed the same source, and the table glides between frames.
// ---------------------------------------------------------------------------------------
/** Replay: the selected step's motion. Live: the change since the last projected network. */
function currentStepMotion(): NetworkStepMotion | null {
  const state = $networkMachineRuntime;
  if (state.selectedStep) {
    liveMotion = null;
    return state.motion;
  }
  const signature = graphProjections.map((projection) => `${projection.source.runtimeId}:${projection.source.height}`).sort().join("|");
  if (liveMotion?.signature !== signature) {
    const motion = liveMotion && deriveNetworkStepMotion({ key: `live:${signature}`, previous: liveMotion.projections, current: graphProjections, activity: [] });
    liveMotion = { signature, projections: graphProjections, motion };
  }
  return liveMotion.motion;
}
/** The frames of the step before, seen through the same lens. */
function replicasBefore(): Replicas {
  const { previousFrames } = $networkMachineRuntime;
  if (previousFrames.size === 0) return new Map();
  const projections = buildRuntimeGraphProjections({
    runtimeMap: $runtimes, activeRuntimeId: $activeRuntimeId, controllerRuntimeId: $runtimeControllerHandle.runtimeId, scope: $runtimeGraphScope,
    networkState: { ...$networkMachineRuntime, frames: previousFrames }, liveRemoteFrames: new Map(), currentEnv: null,
  });
  return materializeRuntimeGraphReplicas(mergeRuntimeGraphProjections(projections, lens, $runtimeGraphScope));
}
/** What the step is about stands in full colour, the rest fades toward the paper. One account alone is seen from near. */
function viewOfStep(): Pick<TableState, "fadeOf" | "subject"> {
  const step = $networkMachineRuntime.selectedStep;
  const motion = step ? currentStepMotion() : null;
  const cue = step ? activeNetworkMachineCue(step.cues) : null;
  const focus = resolveNetworkCueFocus(cue, motion);
  const changed = step ? changedAccounts(replicasBefore(), graphReplicaProjection) : [];
  // The opening of a chapter shows everything that happened before it.
  if (!step || !cue || (!focus && changed.length === 0) || cue.condensePrior) return { fadeOf: () => 0, subject: null };
  const known = mergedRuntimeGraph.accounts.map(({ accountId }) => accountId);
  const accounts = accountsOfStep(focus, changed, known);
  const onChain = reachedChain(motion);
  const about = new Set([...accounts, ...[...accounts].flatMap((id) => id.split(":")), ...(onChain || accounts.size === 0 ? focus?.entityIds ?? [] : [])]);
  const fadeOf = (piece: string): 0 | 1 => {
    const kind = piece.slice(0, piece.indexOf(":"));
    if (kind === "debt") return 0;
    return (kind === "depository" ? onChain : about.has(piece.slice(kind.length + 1))) ? 0 : 1;
  };
  // A step that changes nothing under an old caption leaves the viewer where they are.
  if (stage && !onChain && changed.length === 0 && cue.at.height < step.event.height) return { fadeOf, subject: stage.subject };
  const [only, ...others] = known.filter((account) => accounts.has(account));
  return { fadeOf, subject: presentMode && only && others.length === 0 && !onChain ? only : null };
}
/** The live network shows by itself how its first bank can pay its second. */
$: paymentRoute = env && !presentMode && !$networkMachineRuntime.selectedStep && mergedRuntimeGraph.nodes.length >= 2
  ? buildGraphAvailableRoutes({ replicas: graphReplicaProjection, from: mergedRuntimeGraph.nodes[0]!.entityId, to: mergedRuntimeGraph.nodes[1]!.entityId, getEntityShortName })[0]?.path ?? []
  : [];
const chainIsSubject = (): boolean => mergedRuntimeGraph.jMachines.some(({ selected }) => (stage?.fadeOf(`depository:${selected.name}`) ?? 0) < 1);
/** Selection, pointer, and which runtime a step belongs to when several are merged. */
function marksOnTable(): Map<string, number[]> {
  const marks = new Map<string, number[]>();
  const mark = (id: string, color: number): void => void marks.set(id, [...(marks.get(id) ?? []), color]);
  if (selectedGraphEntityId) mark(selectedGraphEntityId, GRAPH_PALETTE.ink);
  if (selectedConnectionPair) mark(canonicalAccountId(...selectedConnectionPair), GRAPH_PALETTE.ink);
  if (hoveredId && !marks.has(hoveredId)) mark(hoveredId, GRAPH_PALETTE.rail);
  paymentRoute.slice(1).forEach((id, index) => mark(canonicalAccountId(paymentRoute[index]!, id), getGraphThemeColors(settings.theme).route));
  const step = $networkMachineRuntime.selectedStep;
  if (!presentMode && step && mergedRuntimeGraph.sources.length > 1) {
    const color = new THREE.Color(step.activeRuntimeColor).getHex();
    for (const node of mergedRuntimeGraph.nodes) if (node.provenance.includes(step.activeRuntimeId)) mark(node.entityId, color);
    for (const account of mergedRuntimeGraph.accounts) if (account.provenance.includes(step.activeRuntimeId)) mark(account.accountId, color);
  }
  return marks;
}
function bankName(entityId: string): string {
  const projected = String(mergedRuntimeGraph.nodes.find((node) => node.entityId === entityId)?.selected.label || "").trim();
  const name = projected && projected.toLowerCase() !== entityId.toLowerCase() ? projected : getEntityShortName(entityId);
  const flag = getGraphEntityFlag(findGraphReplicaByEntityId(graphReplicaProjection, entityId)?.signerId);
  return flag ? `${flag} ${name}` : name;
}
/** Inputs a bank still has to send (↑) and to receive (↓). Only the live network has them. */
function mempoolNote(entityId: string): string {
  if (isRecorded()) return "";
  const own = findGraphReplicaByEntityId(graphReplicaProjection, entityId);
  let out = own?.mempool?.length ?? 0;
  let incoming = 0;
  for (const account of own?.state?.accounts?.values() ?? []) out += graphAccountMempoolCount(account);
  for (const replica of graphReplicaProjection.values()) incoming += graphAccountMempoolCount(replica.state?.accounts?.get(entityId));
  return [out > 0 ? `↑${out}` : "", incoming > 0 ? `↓${incoming}` : ""].filter(Boolean).join(" ");
}
function tableWords(): Parameters<typeof tableLabels>[1] {
  const recorded = isRecorded();
  const motion = currentStepMotion();
  const { previousFrames } = $networkMachineRuntime;
  const before = previousFrames.size > 0 ? reservesByEntity(previousFrames, selectedTokenId) : null;
  const amount = (tokenId: number, minor: bigint): string => `${formatLedgerAmount(minor, tokenOf(tokenId))}${tokenId === selectedTokenId ? "" : ` ${getTokenSymbol(tokenId)}`}`;
  const about = (piece: string): boolean => stage === null || stage.fadeOf(piece) < 1;
  return {
    nameOf: bankName,
    amount,
    noteFor: mempoolNote,
    headingOf: (name) => {
      const [network = name, ...building] = name.split(" · ");
      const machine = mergedRuntimeGraph.jMachines.find(({ selected }) => selected.name === name)?.selected;
      // Only a materialized J replica knows its block height; a graph frame's is the R-frame.
      const height = machine?.machine ? ` · block ${machine.height}` : "";
      const finalized = broadcastEnabled ? motion?.jFinalized ?? 0 : 0;
      const note = $networkMachinePresentation?.compact ? []
        : finalized > 0 ? [`${finalized === 1 ? "block" : `${finalized} blocks`} final`]
        : about(`depository:${name}`) ? [] : ["untouched", "by this step"];
      // The words around the model already name the only network of a presentation.
      const title = presentMode && building.length > 0 && mergedRuntimeGraph.jMachines.length === 1 ? building : [network, ...building];
      return { title: [...title.slice(0, -1), `${title.at(-1)}${height}`], note };
    },
    reserveChanges: new Map(mergedRuntimeGraph.nodes.flatMap(({ entityId }): Array<[string, LabelLine]> => {
      const now = findGraphReplicaByEntityId(graphReplicaProjection, entityId)?.state?.reserves;
      const change = before ? (now instanceof Map ? now.get(selectedTokenId) ?? now.get(String(selectedTokenId)) ?? 0n : 0n) - (before.get(entityId) ?? 0n) : 0n;
      return change === 0n ? [] : [[entityId, { text: `${change > 0n ? "+" : ""}${amount(selectedTokenId, change)}`, tone: "quiet" }]];
    })),
    speaks: (account) => (recorded
      ? about(`account:${account}`)
      : mergedRuntimeGraph.accounts.length <= 4 || account.split(":").includes(selectedGraphEntityId) || (selectedConnectionPair !== null && canonicalAccountId(...selectedConnectionPair) === account)),
    reserveAmounts: !recorded || chainIsSubject(),
    everyPart: !presentMode || Boolean(stage?.subject),
  };
}
// ---------------------------------------------------------------------------------------
// The camera: one shot that holds the subject, moved at most once per step.
// ---------------------------------------------------------------------------------------
function stageShot({ inside, around }: Subject): CameraShot | null {
  if (!stage || banks.length === 0) return null;
  const size = canvasSize();
  const { strong } = labelType();
  // Names and amounts stand before the model and reserves behind it: at the left and at the right of an upright one.
  const words = size.width < 360 ? { left: 0.6, top: 0.6, right: 0.6, bottom: 2.6 }
    : stage.turned ? { left: 7.6, top: stage.subject ? 0.4 : 3.4, right: chainIsSubject() ? 7.6 : 1.4, bottom: 1.2 } : { left: 1.6, top: 4.3, right: 1.6, bottom: 3.4 };
  return frameTable(
    { inside, around }, LENS_DEGREES, viewDirection(stage), size, freeWindow(),
    { left: words.left * strong, top: words.top * strong, right: words.right * strong, bottom: words.bottom * strong },
  );
}
/** True when the camera leaves for another shot. */
function moveCamera(shot: CameraShot | null, glide: boolean): boolean {
  if (!shot || (directedShot && sameShot(shot, directedShot))) return false;
  directedShot = shot;
  cameraTween = { from: currentCameraShot(camera, controls.target), to: shot, startMs: performance.now(), durationMs: glide ? atSpeed(CAMERA_MS) : 1 };
  invalidate();
  return glide;
}
/** A cue with a camera flies there; in presentation every other step has the shot of its subject. */
function directCamera(pushed: boolean): boolean {
  const step = $networkMachineRuntime.selectedStep;
  const cue = step ? activeNetworkMachineCue(step.cues) : null;
  const network = [...mergedRuntimeGraph.sources.map((source) => source.runtimeId), ...mergedRuntimeGraph.nodes.map((node) => node.entityId), ...mergedRuntimeGraph.accounts.map((account) => account.accountId)].join("|");
  const first = !fittedNetwork;
  const grown = network !== fittedNetwork;
  fittedNetwork = network;
  if (cue?.camera) return moveCamera(shotFromCameraCue(cue.camera, camera.fov), !first);
  if (presentMode && stage) return moveCamera(stageShot(tableSubject(layOutTable(stage))), !first && directedShot !== null);
  // Money that arrives later can push a bank out of the picture. The picture follows until a hand moves the camera.
  if ((grown && (!savedSettings.camera || isRecorded())) || (pushed && directedShot)) fitCameraToBanks();
  return false;
}
function fitCameraToBanks(): void {
  directedShot = null;
  if (!stage) return;
  const connected = connectedRuntimeGraphEntityIds(mergedRuntimeGraph);
  moveCamera(stageShot({ inside: tablePoints(layOutTable(stage), !presentMode && connected.size >= 2 ? connected : null), around: [] }), false);
}
// ---------------------------------------------------------------------------------------
// Pointer: hover, select, drag a bank across the table, open its wallet.
// ---------------------------------------------------------------------------------------
type PointerAt = { clientX: number; clientY: number };
function pointAt({ clientX, clientY }: PointerAt): void {
  const rect = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2), camera);
}
const pieceUnderPointer = (kind: string): string | null => pieceIdOf(raycaster.intersectObjects(pieces.objects(kind), true)[0]?.object);
const bankUnderPointer = (): GraphEntityData | undefined => bankById(pieceUnderPointer("bank"));
function accountUnderPointer(): [string, string] | null {
  const [left, right] = pieceUnderPointer("account")?.split(":") ?? [];
  return left && right ? [left, right] : null;
}
function startDrag(bank: GraphEntityData): void {
  controls.enabled = false;
  const plane = new THREE.Plane(TABLE_UP.clone(), -bank.position.z);
  const grip = raycaster.ray.intersectPlane(plane, new THREE.Vector3()) ?? bank.position;
  drag = { bank, plane, offset: bank.position.clone().sub(grip), moved: false };
  bank.isDragging = true;
}
function dragOn(event: PointerAt): void {
  pointAt(event);
  const point = drag && raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
  if (!drag || !point) return;
  drag.moved = true;
  drag.bank.position.copy(point.add(drag.offset));
  redrawTable();
}
function endDrag(): { bank: GraphEntityData; moved: boolean } | null {
  controls.enabled = true;
  if (!drag) return null;
  const { bank, moved } = drag;
  drag = null;
  bank.isDragging = false;
  if (moved) {
    dropBank(bank);
    justDragged = true;
    setTimeout(() => { justDragged = false; }, 100);
  }
  return { bank, moved };
}
function dropBank(bank: GraphEntityData): void {
  bank.isPinned = true;
  directedShot = null;
  spaceBanks();
  saveBankPosition(bank);
  redrawTable();
}
function onMouseDown(event: MouseEvent) {
  if (event.button !== 0) return;
  pointAt(event);
  const bank = bankUnderPointer();
  if (!bank) return;
  event.preventDefault();
  startDrag(bank);
  selectGraphEntity(bank);
}
/** Shows the figures of the bank or account under the pointer beside it. */
function hover(id: string, event: PointerAt | null): void {
  if (id === hoveredId) {
    if (event && tooltip.visible) tooltip = { ...tooltip, x: event.clientX, y: event.clientY };
    if (event && dualTooltip.visible) dualTooltip = { ...dualTooltip, x: event.clientX, y: event.clientY };
    return;
  }
  hoveredId = id;
  renderer.domElement.style.cursor = id ? "pointer" : "";
  const [left, right] = id.split(":");
  const at = { visible: true, x: event?.clientX ?? 0, y: event?.clientY ?? 0 };
  tooltip = id && !right ? { ...at, content: getEntityBalanceInfo(id) || "No reserves" } : { ...tooltip, visible: false };
  if (left && right) {
    const info = getDualConnectionAccountInfo(left, right);
    dualTooltip = { ...at, leftContent: info.left, rightContent: info.right, leftEntity: info.leftEntity, rightEntity: info.rightEntity };
  } else dualTooltip = NO_DUAL_TOOLTIP;
  redrawTable();
}
function onMouseMove(event: MouseEvent) {
  if (drag) {
    dragOn(event);
    return;
  }
  if (event.buttons !== 0) return; // The camera is being turned.
  pointAt(event);
  hover(bankUnderPointer()?.id ?? accountUnderPointer()?.join(":") ?? "", event);
}
function onMouseClick(event: MouseEvent) {
  if (justDragged) return;
  pointAt(event);
  const bank = bankUnderPointer();
  const account = bank ? null : accountUnderPointer();
  const depository = bank || account ? null : pieceUnderPointer("depository");
  if (depository) {
    const place = layOutTable(stage!).depositories.find((candidate) => candidate.name === depository)!.center;
    if (!presentMode) lookAt({ x: place.x, y: place.y, z: place.z });
    panelBridge.emit("openJurisdiction", { jurisdictionName: depository });
    return;
  }
  if (bank || account) showAllRcpanInspector = false;
  selectedConnectionPair = account;
  if (bank) selectGraphEntity(bank);
  else {
    selectedGraphEntityId = "";
    redrawTable();
  }
}
function selectGraphEntity(bank: GraphEntityData): void {
  selectedGraphEntityId = bank.id;
  redrawTable();
  panelBridge.emit("entity:selected", { entityId: bank.id });
}
async function openGraphEntityWallet(bank: GraphEntityData): Promise<void> {
  selectGraphEntity(bank);
  saveBirdViewSettings(false);
  const mergedNode = mergedRuntimeGraph.nodes.find((node) => node.entityId === bank.id);
  const targetRuntimeId = requireActionableGraphNodeRuntimeId(mergedNode, $activeRuntimeId);
  if (targetRuntimeId !== $activeRuntimeId) {
    if (!$runtimes.has(targetRuntimeId)) throw new Error(`GRAPH_ENTITY_RUNTIME_MISSING:${targetRuntimeId}`);
    await runtimeOperations.selectRuntime(targetRuntimeId);
  }
  const actionableState = mergedNode?.states.find((state) => state.runtimeId === targetRuntimeId);
  const entityName = mergedNode?.selected.label || getGraphEntityNameFromGossip(env?.gossip, bank.id) || bank.id;
  const signerId = actionableState?.signerId || getGraphSignerIdForEntity(graphReplicaProjection, bank.id) || bank.id;
  if (isVRActive) immersiveWalletSurface?.open({ entityId: bank.id, entityName, signerId });
  panelBridge.emit("openEntityOperations", { entityId: bank.id, entityName, signerId });
}
function requestGraphEntityWallet(bank: GraphEntityData): void {
  void openGraphEntityWallet(bank).catch((error) => {
    graphProjectionError = error instanceof Error ? error.message : String(error);
    console.error("Failed to open graph entity wallet:", error);
  });
}
function handleGraphGestureOutcome(outcome: GraphGestureOutcome, bank: GraphEntityData): void {
  if (outcome === "open") requestGraphEntityWallet(bank);
  else if (outcome === "select" || outcome === "drag-end") selectGraphEntity(bank);
}
function onMouseDoubleClick(event: MouseEvent) {
  pointAt(event);
  const bank = bankUnderPointer();
  if (bank) requestGraphEntityWallet(bank);
}
function onTouchStart(event: TouchEvent) {
  event.preventDefault();
  const touch = event.touches[0];
  if (event.touches.length !== 1 || !touch) return;
  pointAt(touch);
  const bank = bankUnderPointer();
  if (!bank) return;
  startDrag(bank);
  graphGestureState = beginGraphGesture(graphGestureState, { sourceId: "touch:primary", entityId: bank.id, at: event.timeStamp });
}
function onTouchMove(event: TouchEvent) {
  event.preventDefault();
  const touch = event.touches[0];
  if (event.touches.length === 1 && touch) dragOn(touch);
}
function onTouchEnd(event: TouchEvent) {
  event.preventDefault();
  const released = endDrag();
  if (!released) return;
  const result = endGraphGesture(graphGestureState, { sourceId: "touch:primary", entityId: released.bank.id, at: event.timeStamp, moved: released.moved });
  graphGestureState = result.state;
  handleGraphGestureOutcome(result.outcome, released.bank);
}
function graphRenderSnapshot() {
  const rect = renderer?.domElement?.getBoundingClientRect?.();
  return {
    scope: $runtimeGraphScope,
    canonicity: lens,
    sources: mergedRuntimeGraph.sources.map((source) => source.runtimeId),
    nodes: banks.map((bank) => {
      const projected = graphWorld.localToWorld(bank.position.clone()).project(camera);
      const node = mergedRuntimeGraph.nodes.find((candidate) => candidate.entityId === bank.id);
      return {
        entityId: bank.id,
        label: node?.selected.label ?? bank.id,
        provenance: [...(node?.provenance ?? [])],
        selected: bank.id === selectedGraphEntityId,
        screen: rect
          ? {
              x: rect.left + ((projected.x + 1) / 2) * rect.width,
              y: rect.top + ((1 - projected.y) / 2) * rect.height,
            }
          : null,
      };
    }),
    accounts: mergedRuntimeGraph.accounts.map((account) => ({ accountId: account.accountId, provenance: [...account.provenance] })),
    labels: labelLayer.snapshot(),
    moving: Boolean(tableTween || cameraTween),
    timeline: $networkMachineRuntime.selectedStep
      ? {
          runtimeId: $networkMachineRuntime.selectedStep.activeRuntimeId,
          height: $networkMachineRuntime.selectedStep.event.height,
          timestamp: $networkMachineRuntime.selectedStep.event.timestamp,
        }
      : null,
  };
}
registerDebugSurface("graph", () => ({ snapshot: graphRenderSnapshot }));
function updateSelectedToken() {
  const availableTokens = collectGraphTokenIds(graphReplicaProjection);
  if (!availableTokens.includes(selectedTokenId) && $runtimeFrameTimeIndex === -1) {
    selectedTokenId = availableTokens.includes(1) ? 1 : availableTokens[0]!;
    saveBirdViewSettings();
  }
}
function getEntityBalanceInfo(entityId: string): string {
  return formatGraphEntityBalanceInfo({
    entityId,
    replicas: graphReplicaProjection,
    selectedTokenId,
    getTokenSymbol,
    getTokenDecimals,
  });
}
function getEntityShortName(entityId: string): string {
  return formatGraphEntityShortNameFromReplicas({
    entityId,
    replicas: graphReplicaProjection,
    getEntityShortId: (value) => XLN?.getEntityShortId?.(value),
  });
}
function getDualConnectionAccountInfo(entityA: string, entityB: string): { left: string; right: string; leftEntity: string; rightEntity: string } {
  return formatGraphDualConnectionAccountInfoFromReplicas({
    entityA,
    entityB,
    replicas: graphReplicaProjection,
    selectedTokenId,
    getAccountTokenDelta,
    deriveEntry: (tokenDelta, isLeft) => deriveGraphEntry(XLN, tokenDelta, isLeft),
    getEntityShortName: bankName,
    getTokenDecimals,
  });
}
function toggleBarsMode() {
  barsMode = barsMode === "close" ? "spread" : "close";
  saveBirdViewSettings();
  redrawTable();
}
$: deriveDeltaFn = XLN?.deriveDelta ?? null;
$: allowInspector = !presentMode || !$networkMachinePresentation?.detailsOpen;
$: allRcpanAccounts = (allowInspector && deriveDeltaFn)
  ? rcpanAccountsFromReplicas(graphReplicaProjection, (delta, isLeft) => deriveDeltaFn(delta, isLeft), bankName)
  : [] as RcpanAccountView[];
$: inspectorRcpanAccounts = (allowInspector && deriveDeltaFn && (selectedConnectionPair || selectedGraphEntityId || showAllRcpanInspector))
  ? rcpanAccountsFromReplicas(
      graphReplicaProjection,
      (delta, isLeft) => deriveDeltaFn(delta, isLeft),
      bankName,
      showAllRcpanInspector
        ? undefined
        : { pair: selectedConnectionPair, entityId: selectedGraphEntityId || null },
    )
  : [] as RcpanAccountView[];
$: inspectorOpen = allowInspector && Boolean(selectedConnectionPair || selectedGraphEntityId || showAllRcpanInspector);
$: inspectorTitle = showAllRcpanInspector
  ? `All RCPAN Accounts (${allRcpanAccounts.length})`
  : selectedConnectionPair
    ? `${bankName(selectedConnectionPair[0])} ↔ ${bankName(selectedConnectionPair[1])}`
    : selectedGraphEntityId
      ? bankName(selectedGraphEntityId)
      : "";
$: inspectorReserves = selectedGraphEntityId ? getEntityBalanceInfo(selectedGraphEntityId) : "";
$: canOpenSelectedWallet = Boolean(selectedGraphEntityId && banks.some((bank) => bank.id === selectedGraphEntityId) && $runtimes.size > 0);
function handleOpenSelectedWallet(): void {
  const bank = bankById(selectedGraphEntityId);
  if (bank) requestGraphEntityWallet(bank);
}
function handleCloseInspector(): void {
  selectedGraphEntityId = "";
  selectedConnectionPair = null;
  showAllRcpanInspector = false;
  redrawTable();
}
function handleToggleAllRcpan(): void {
  showAllRcpanInspector = !showAllRcpanInspector;
  if (showAllRcpanInspector) {
    selectedConnectionPair = null;
  }
}
async function handleLoadDemoTrail(slug: string): Promise<void> {
  activeDemoTrail = slug;
  if (!slug) {
    networkMachineRuntimeOperations.dispose();
    return;
  }
  fittedNetwork = "";
  const trail = await fetchDemoNetworkTrail(slug);
  const machine = await networkMachineRuntimeOperations.loadTrail(trail);
  const condenseIdx = machine.steps.findIndex((step) => step.cues.some((cue) => cue.condensePrior === true));
  await networkMachineRuntimeOperations.selectStep(condenseIdx >= 0 ? condenseIdx : 0);
}
function handleOpenPresentMode(): void {
  const slug = activeDemoTrail || new URLSearchParams(window.location.search).get("trail")?.trim() || DEMO_STORY[0]?.trail || "ahb";
  window.location.assign(demoChapterHref(slug));
}
function handleVrPaymentClick(): void {
  const from = banks[Math.floor(Math.random() * banks.length)];
  const to = banks[Math.floor(Math.random() * banks.length)];
  if (from && to && from.id !== to.id) {
    panelBridge.emit("vr:payment", { from: from.id, to: to.id });
  }
}
function handleVrAutoRotateClick(): void {
  autoRotate = !autoRotate;
  panelBridge.emit("settings:update", { key: "autoRotate", value: autoRotate });
}
</script>
<div class="graph3d-host">
<Graph3DViewport
  bind:container
  {showFpsOverlay}
  {renderFps} {frameTime}
  entityCount={banks.length} connectionCount={mergedRuntimeGraph.accounts.length} {particleCount} {presentMode}
  detailsOpen={$networkMachinePresentation?.detailsOpen === true}
  {barsMode} {isVRActive} {tooltip} {dualTooltip}
  scaleRuler={stageScaleRuler} stageBottom={presentMode ? $presentationWindow?.bottom ?? null : null}
  runtimeScope={$runtimeGraphScope} runtimeScopeOptions={graphRuntimeOptions} canonicity={lens} sourceCount={mergedRuntimeGraph.sources.length}
  desyncCount={graphDesyncCount} projectionError={graphProjectionError} runtimeNodeLabels={mergedRuntimeGraph.nodes.map((node) => node.selected.label)} timelineRuntimeId={$networkMachineRuntime.selectedStep?.activeRuntimeId ?? ''}
  timelineRuntimeColor={$networkMachineRuntime.selectedStep?.activeRuntimeColor ?? ''} timelineHeight={$networkMachineRuntime.selectedStep?.event.height ?? 0} timelineTimestamp={$networkMachineRuntime.selectedStep?.event.timestamp ?? 0}
  onRuntimeScopeChange={(scope) => { void selectGraphRuntimeScope(scope).catch(reportGraphInitError); }}
  onCanonicityChange={selectGraphCanonicity}
  inspectorOpen={inspectorOpen}
  inspectorTitle={inspectorTitle}
  inspectorReserves={inspectorReserves}
  inspectorAccounts={inspectorRcpanAccounts}
  totalRcpanCount={allRcpanAccounts.length}
  inspectorTokenOf={tokenOf}
  {canOpenSelectedWallet}
  {activeDemoTrail}
  demoTrailOptions={DEMO_STORY.map((item, idx) => ({ value: item.trail, label: `${idx + 1}. ${item.title}` }))}
  onOpenSelectedWallet={handleOpenSelectedWallet}
  onCloseInspector={handleCloseInspector}
  onToggleAllRcpan={handleToggleAllRcpan}
  onFitCamera={fitCameraToBanks}
  onLoadDemoTrail={(slug) => { void handleLoadDemoTrail(slug).catch(reportGraphInitError); }}
  onOpenPresentMode={handleOpenPresentMode}
  {toggleBarsMode} {handleVrPaymentClick} {handleVrAutoRotateClick} {exitVR}
/>
</div>

<style>
  .graph3d-host {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }
</style>
