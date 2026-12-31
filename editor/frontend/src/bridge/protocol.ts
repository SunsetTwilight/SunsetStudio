// ============================================================
//  C++ (SunsetEditor) とやり取りするメソッドとイベントの型。
//  C++ 側は editor/src/app/EditorApp.cpp。形を変えたら両方を直し、互換性がなければ PROTOCOL_VERSION を上げる。
// ============================================================

export const PROTOCOL_VERSION = 1;

export interface EngineInfo {
  status: 'starting' | 'ready' | 'failed';
  abi: number;
  adapter?: string;
  api?: string;
  error?: string;
}

export interface AppInfo {
  app: string;
  version: string;
  protocol: number;
  engine: EngineInfo;
  methods: string[];
  window?: { customFrame: boolean; maximized: boolean; devTools: boolean }; // UI が描くタイトルバー
}

export type LogLevel = 'error' | 'warning' | 'info';

// 言語で変わる文 (ログの行。ほかの文は client.ts が文字列にして渡す)。文字列はそのままの文、オブジェクトはテーブル (C++ の services/Messages.def) の ID と値
export type Text = string | { id: string; args: Text[] };

export interface TextTable {
  language: string; // 選んでいる言語 ('ja' など)
  languages: { code: string; name: string }[];
  messages: Record<string, Record<string, string>>; // 言語 → ID → 文
}

export interface LogEntry {
  timeMs: number;
  level: LogLevel;
  source: string; // app / engine / shader / pipeline / d3d12
  id: number;
  text: Text;
}

// レンダーグラフのパスごとの GPU 時間
export interface PassTiming {
  name: string;
  gpuMs: number;
}

// ビューポートのフレームの統計 (約 0.5 秒ごと)
export interface FrameStats {
  fps: number;
  frameMs: number;
  cpuMs: number; // 記録と submit (Present の待ちを除く)
  width: number;
  height: number;
  frames: number;
  gpuMs: number; // グラフ全体の GPU 時間 (数フレーム前のもの)
  passes: PassTiming[]; // パスごとの GPU 時間 (実行順)
}

// ビューポートの矩形。WebView のクライアント座標の CSS px と devicePixelRatio
// ビューポートのギズモ (選んだ物体を動かす)
export interface GizmoState {
  mode: 'move' | 'rotate' | 'scale';
  space: 'world' | 'local';
}
// ギズモで動かしている途中の物体の値
export interface GizmoLive {
  id: string;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
  visible: boolean;
  // ビューポートに重なる Web の要素 (メニューなど) の矩形 (CSS px)。その部分を切り抜いて Web を見せる
  holes?: { x: number; y: number; width: number; height: number }[];
}

// ---- スキーマ (gfxDescribeStruct / gfxDescribeEnum の JSON) ----
export type FieldType =
  | 'bool'
  | 'uint8'
  | 'int32'
  | 'uint32'
  | 'float'
  | 'enum'
  | 'flags'
  | 'struct'
  | 'string'
  | 'handle'
  | 'cstring'
  | 'pointer';

export interface FieldDesc {
  name: string;
  type: FieldType;
  enum?: string;
  struct?: string;
  count: number; // 1 = スカラー。string のときは最大のバイト数 (終端を含む)
  min?: number;
  max?: number;
  serialized: boolean; // false = ハンドルなど (JSON に出ない。表示だけ)
  default?: unknown;
  tooltip?: string; // 対応する D3D12 のメンバー
}

export interface StructDesc {
  name: string;
  size: number;
  fields: FieldDesc[];
}

export interface EnumDesc {
  name: string;
  flags: boolean;
  values: { name: string; value: number }[];
}

export interface TypeDescription {
  type: string;
  structs: Record<string, StructDesc>;
  enums: Record<string, EnumDesc>;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface PipelineInfo {
  id: string; // パイプラインのアセットのパス ("pipelines/gbuffer.json")
  label: string;
  type: string;
}

// ---- レンダーグラフ (ビューポート) ----
export type SkipReason = 'disabled' | 'condition' | 'culled' | 'unconnected';

export interface GraphDiagnostic {
  level: 'error' | 'warning';
  path: string; // "passes[Lighting].inputs[0].bind"
  text: string;
}

export interface GraphResourceInfo {
  name: string;
  kind: string; // texture / buffer / imported
  used: boolean;
  firstPass: number;
  lastPass: number;
  generated?: boolean; // 未接続の出力のためにコンパイラーが作ったテクスチャ ("<パス>.<定義名>")
  format?: string; // generated のときのフォーマット
}

export interface GraphInfo {
  file: string; // "graphs/viewport.json"
  revision: number; // 切り替わるたびに増える
  graph: JsonObject; // グラフのアセットの JSON (エンジンの graphToJson と同じ形)
  order: string[]; // 実行するパス (実行順)
  skipped: { name: string; reason: SkipReason }[];
  diagnostics: GraphDiagnostic[];
  resources: GraphResourceInfo[];
  pipelines: string[]; // プロジェクトのパイプラインのアセット
}

// ---- プロジェクト (M4a) ----
export interface ProjectInfo {
  open: boolean;
  name?: string;
  file?: string; // .sunsetproj の絶対パス
  dir?: string;
  assetRoot?: string;
  engine?: string;
  graph?: string;
  legacyLayout?: boolean; // 古い構成 (Assets/ の下)。project.migrate で直下に並べる構成に移せる
  // マテリアル (M5-4) のころのプロジェクト: 移すもの (changes) と、手で直すもの (manual)。project.migrateMaterials で移す
  materialMigration?: { changes: string[]; manual: string[] } | null;
  scene?: string; // ビューポートのシーン (アセットのパス)
}

// シーン (scene.*、M5-2)
export interface SceneObjectJson {
  id: string;
  name: string;
  model: string; // "builtin:cube" / "asset:<ID>"
  parent: string | null;
  position: [number, number, number];
  rotation: [number, number, number]; // 度 (X → Y → Z の順に回す)
  scale: [number, number, number];
  visible: boolean;
  color: [number, number, number, number]; // 物体の色 (シェーダーの gColor)
  materials?: Record<string, string>; // M5-4 のマテリアルの割り当て (2026-10-22 に外した。読み書きで保つだけ)
  light?: SceneLightJson; // あればライト (モデルは描かない。M5-5)
  castShadow?: boolean; // false なら影を落とさない (書いていなければ落とす)
  layers?: string[]; // 描画レイヤー (drawList の layer)。書いていなければ "Opaque"、空 = どこにも描かない
  slotLayers?: Record<string, string[]>; // スロット → 描画レイヤー (物体の layers を上書き)
  // 描画ノードのリソースの値: layer → { 変数: 値 / "asset:<ID>" }。slotNodeParams はスロットごとの上書き
  nodeParams?: Record<string, Record<string, JsonValue>>;
  slotNodeParams?: Record<string, Record<string, Record<string, JsonValue>>>;
}

// 描画ノードのリソース (scene.nodeResources): 描画ノードのシェーダーが使う、グラフがつながない cbuffer とテクスチャ
export interface NodeResourceVar {
  name: string;
  type: 'float' | 'int' | 'uint' | 'bool';
  rows: number;
  columns: number;
  elements: number; // 配列の要素数 (0 = 配列でない)
}
export interface NodeResourceInfo {
  layer: string;
  pass: string;
  pipeline: string;
  ok: boolean;
  error?: string; // つなげないルートパラメーターがある (このノードでは描かない)
  cbuffers: { name: string; register: number; vars: NodeResourceVar[] }[];
  textures: { name: string; srgb: boolean; default: 'white' | 'flatNormal' }[];
  imported: Record<string, Record<string, JsonValue>>; // スロット → 取り込んだ値 (名前で合わせる既定)
}
export interface SceneShadowJson {
  enabled: boolean;
  bias: number;
  normalBias: number;
  softness: number;
}
export interface SceneLightJson {
  type: string; // lights/<種類>.light.json
  params: Record<string, JsonValue>; // 書いていない値は種類の既定値
  links?: string[]; // 照らす物体の id (子も含む。なければすべて)
  shadow?: SceneShadowJson; // 影 (今は最初の平行光源だけ)
  excludePasses?: string[]; // 照らさないパス (なければ、ライトを使うすべてのパスを照らす。nodegraph/lights.ts)
}
// ライトの種類 (M5-5)
export interface LightParamInfo {
  name: string;
  label: string;
  type: 'float' | 'float2' | 'float3' | 'float4' | 'color';
  default: number | number[];
  min?: number;
  max?: number;
}
export interface LightTypeInfo {
  id: string;
  label: string;
  shape?: string;
  params: LightParamInfo[];
  error?: string; // 定義を読めない / 関数のファイルがない
}
export interface SceneJson {
  version: number;
  objects: SceneObjectJson[];
  editor?: JsonValue;
}
export interface SceneInfo {
  file: string;
  revision: number;
  dirty: boolean;
  scene: SceneJson;
  error?: string; // 読めなかった理由 (編集 / 保存はできない)
}

// アセットのライブラリ (M5-3): プロジェクトの assets/ (SunsetAsset)
export interface LibraryModelInfo {
  nodes: number;
  meshes: number;
  vertices: number;
  triangles: number;
  slots: number;
  skins: number;
  morphs: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  loadMs: number;
  slotNames: string[]; // スロットの名前 (描画レイヤーのスロットごとの上書きのキー)
}

export interface LibraryModelState {
  status: 'loading' | 'ready' | 'error';
  error?: string;
  info?: LibraryModelInfo;
}
export interface LibraryAsset {
  id: string; // 小文字の 16 進 32 文字 (シーンは "asset:<id>" で参照する)
  path: string; // assets/ からの相対パス
  importer: string; // "model" / "texture" …
  external: boolean; // 外部のファイルを参照している (コピーしていない)
  source?: string; // 外部のファイルのパス
  missing: boolean; // 元のファイルがない
  cached: boolean; // キャッシュ (Cache/assets) が新しい
  model?: LibraryModelState; // 読んだ (読んでいる) モデル
}
export interface LibraryInfo {
  assets: LibraryAsset[];
  extensions: string[];
}
// 縮小した画像 (RGBA8 の base64)
export interface LibraryThumbnail {
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  rgba: string;
}
export interface LibraryImportResult {
  canceled?: boolean;
  id?: string;
  path?: string;
  copied?: string[];
  warnings?: string[];
}

export interface RecentProject {
  file: string;
  name: string;
  exists: boolean;
}

export interface ProjectTemplate {
  id: string;
  label: string;
}

// ---- 編集の履歴 (Undo / Redo) ----
export interface EditState {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string;
  redoLabel: string;
  undoCount: number;
  redoCount: number;
}

// ---- パスの入力 / 出力とシェーダーの宣言のつながり (pass.linkage) ----
export interface ShaderDeclInfo {
  name: string;
  type: string; // Texture2D / RWTexture2D<float4> …
  cls: 't' | 'u' | 'b' | 's';
  reg: number;
  space: number;
  register: string; // "t0" / "t1, space1"
  used: boolean; // シェーダーが使っている (リフレクションにある)
  file: string;
  line: number;
}
// ok: つながっている / noDecl: 届く先の宣言がない / unused: 宣言しているが使っていない /
// noSlot: bind がパイプラインのテーブルの外 / none: シェーダーの変数を使わない使い方 (DSV、Copy など)
export type LinkStatus = 'ok' | 'noDecl' | 'unused' | 'noSlot' | 'none';
// 入力 / 出力の型 (届く先のシェーダーの変数 / SV_Target の型) とフォーマット、型のずれ
export interface PortTypeInfo {
  index: number;
  type?: string; // "Texture2D<float>" / "float4" / "uint" …
  format?: string; // つないだリソース (未接続の出力はエンジンが作るテクスチャ) のフォーマット
  mismatch?: string; // 型が合わないときの理由
  missing?: string; // シェーダーに宣言がない (宣言を消した)。ノードの〇は残し ⚠ を出す
}
export interface PortTypes {
  revision: number;
  passes: Record<string, PassPorts>;
  constants: Record<string, NodeResourceVar[]>; // 自作の定数のノード → つないだ cbuffer の変数
}
// 定数 (cbuffer) の〇。index はパスの constants の番号
export interface ConstantPort {
  index: number;
  name: string;
  register: string; // "b2"
  missing?: string;
}
// サンプラーの〇。filter / address はパイプラインの今の設定
export interface SamplerPort {
  register: string; // "s0"
  name: string;
  comparison: boolean;
  filter?: string;
  address?: string;
}
export interface PassPorts {
  inputs: PortTypeInfo[];
  outputs: PortTypeInfo[];
  constants: ConstantPort[];
  samplers: SamplerPort[];
  state?: { depth: JsonObject; blend: (JsonObject & { target: number })[] }; // パイプラインの深度と、出力ごとのブレンドの今の設定
  light?: 'all' | 'direction'; // シェーダーが使うライト: すべて (cbuffer Lights) / 最初の平行光源の向き (gLightDir) だけ
  shader?: string; // PS (Compute なら CS)
  io: string; // 入出力の宣言ファイル (.io.hlsli)。分けていなければ空
  shared: string[]; // 同じシェーダーを使うほかのパス
}
export type PortKind = 'input' | 'output' | 'constant' | 'sampler';
export interface PassLinkRef extends PortTypeInfo {
  index: number;
  status: LinkStatus;
  register?: string;
  target?: number; // RTV の番号
  var?: Partial<ShaderDeclInfo> & { name: string; line: number };
}
export interface PassLinkage {
  pass: string;
  pipeline?: string;
  error?: string;
  stages?: { stage: string; file: string }[];
  inputs?: PassLinkRef[];
  outputs?: PassLinkRef[];
  unconnected?: ShaderDeclInfo[]; // どの入力 / 出力もつないでいない t / u の宣言
  targets?: { index: number; name: string; line: number; connected: boolean }[];
}

// ---- リソースビューアー ----
// シェーダー / パイプラインの編集 (asset.* / shader.*)
export interface AssetTemplate {
  id: string;
  kind: 'shader' | 'pipeline';
  label: string;
  folder: string;
  suffix: string;
  stage: '' | 'vs' | 'ps' | 'cs';
  description: string;
}
export interface ShaderReflection {
  shaderModel: number;
  threadGroupSize: [number, number, number];
  instructionCount: number;
  truncated: boolean;
  bindings: JsonObject[]; // GfxShaderBinding (name, type, dimension, bindPoint, bindCount, space …)
  cbuffers: JsonObject[];
  variables: JsonObject[];
  inputs: JsonObject[]; // GfxShaderSignatureParam
  outputs: JsonObject[];
}
export interface ShaderCompileResult {
  path: string;
  stage: 'vs' | 'ps' | 'cs';
  ok: boolean;
  messages: string; // DXC のメッセージ (そのまま)
  reflection?: ShaderReflection;
}
export interface ShaderUsage {
  pipeline: string;
  stage: 'vs' | 'ps' | 'cs';
  entry: string;
  profile: string;
}
export interface ShaderStatus {
  path: string;
  ok: boolean;
  text: string;
}

// 保存していない変更 (project.unsaved / unsaved.changed)
export interface Unsaved {
  graph: boolean; // レンダーグラフ (ノードエディター)
  pipelines: string[]; // パイプラインのアセット
  scene: boolean;
  any: boolean;
}

// 別ウィンドウのプレビュー (preview.*)
export interface PreviewInfo {
  id: number;
  resource: string;
  after: string; // 空でなければ、このパスのあとの時点の内容
  group: string; // その時点を選んだグループ
  status: string; // 表示できない理由 (空なら表示できている)
  mode: 'window' | 'panel'; // 別ウィンドウ / タブのパネル
}

export interface ViewerSettings {
  enabled: boolean;
  resource: string;
  after: string; // 空でなければ、このパスのあとの時点の内容 (resource だけを変えると空に戻る)
  group: string; // その時点を選んだグループ (表示用)
  mip: number;
  channels: number; // bit0 = R, bit1 = G, bit2 = B, bit3 = A
  depthLinear: boolean;
  exposure: number; // EV
  rangeMin: number;
  rangeMax: number;
  gamma: boolean;
  pin: [number, number] | null; // カーソルの代わりに読むテクセル
}

export interface ViewerPixel {
  status: string; // 表示できない理由 (空なら表示できている)
  pixel?: { resource: string; x: number; y: number; mip: number; value: number[]; distance?: number }; // distance: 深度のとき、視点からの距離
}

// JS → C++ (studio.call)
export interface Methods {
  'schema.types': { params: Record<string, never>; result: { structs: string[]; enums: string[] } };
  'schema.describe': { params: { type: string }; result: TypeDescription };
  'pipeline.list': { params: Record<string, never>; result: PipelineInfo[] };
  'pipeline.get': { params: { id: string }; result: { id: string; type: string; desc: JsonObject } };
  'pipeline.update': {
    params: { id: string; desc: JsonObject; label?: string };
    result: { id: string; desc: JsonObject; warnings: string[] };
  };
  'pipeline.save': { params: { id: string }; result: { id: string } };
  'project.migrateMaterials': { params: Record<string, never>; result: { written: string[]; manual: string[] } };
  'project.unsaved': { params: Record<string, never>; result: Unsaved };
  'project.saveAll': { params: Record<string, never>; result: { saved: string[] } };
  'app.closeAnswer': { params: { action: 'save' | 'discard' | 'cancel' }; result: { closing: boolean } };
  'pipeline.allocInput': {
    params: { id: string; pass: string; param?: number; offset?: number; register?: number; label?: string };
    result: { param: number; offset: number; changed: boolean };
  };
  'pass.linkage': { params: { pass: string }; result: PassLinkage };
  'graph.portTypes': { params: Record<string, never>; result: PortTypes };
  'graph.syncPorts': { params: Record<string, never>; result: { changed: boolean } };
  'pass.splitIo': { params: { pass: string }; result: { io: string; shader: string; changed: boolean } };
  'pass.addPort': {
    params: { pass: string; kind: PortKind; name: string; link?: string; graph?: JsonObject };
    result: { file: string; line: number; name: string; register: string };
  };
  'pass.declare': { params: { pass: string; kind: 'input' | 'output'; index: number }; result: { file: string; name: string; line: number } };
  'graph.get': { params: Record<string, never>; result: GraphInfo };
  'graph.set': { params: { graph: JsonObject; label?: string }; result: GraphInfo };
  'edit.state': { params: Record<string, never>; result: EditState };
  'edit.undo': { params: Record<string, never>; result: { label: string; kind: string; target: string; state: EditState } };
  'edit.redo': { params: Record<string, never>; result: { label: string; kind: string; target: string; state: EditState } };
  'graph.save': { params: Record<string, never>; result: { revision: number } };
  'project.info': { params: Record<string, never>; result: ProjectInfo };
  'project.recent': { params: Record<string, never>; result: { projects: RecentProject[]; defaultLocation: string } };
  'project.templates': { params: Record<string, never>; result: ProjectTemplate[] };
  'project.open': { params: { file: string }; result: ProjectInfo };
  'project.create': { params: { location: string; name: string; template: string }; result: ProjectInfo };
  'project.close': { params: Record<string, never>; result: ProjectInfo };
  'project.migrate': { params: Record<string, never>; result: ProjectInfo };
  'scene.get': { params: Record<string, never>; result: SceneInfo };
  'scene.set': { params: { scene: SceneJson; label?: string }; result: { revision: number; dirty: boolean; warnings: string[] } };
  'scene.save': { params: Record<string, never>; result: { revision: number; dirty: boolean } };
  'scene.select': { params: { id: string }; result: { id: string } };
  'app.texts': { params: Record<string, never>; result: TextTable };
  'app.setLanguage': { params: { language: string }; result: { language: string } };
  'gizmo.get': { params: Record<string, never>; result: GizmoState & { handles: Record<string, [number, number]> } };
  'gizmo.set': { params: Partial<GizmoState>; result: GizmoState };
  'scene.pickAt': { params: { x: number; y: number }; result: { id: string } };
  'scene.nodeResources': { params: { id: string }; result: { id: string; nodes: NodeResourceInfo[] } };
  'library.list': { params: Record<string, never>; result: LibraryInfo };
  'library.import': { params: { mode: 'copy' | 'link'; file?: string }; result: LibraryImportResult };
  'library.thumbnail': { params: { id: string }; result: LibraryThumbnail };
  'library.refresh': { params: Record<string, never>; result: { created: number; reIded: number; reloaded: string[] } };
  'library.reimport': { params: { id: string }; result: { id: string } };
  'library.load': { params: { id: string }; result: { id: string; status: string } };
  'light.types': { params: Record<string, never>; result: { types: LightTypeInfo[] } };
  'window.minimize': { params: Record<string, never>; result: { maximized: boolean } };
  'window.toggleMaximize': { params: Record<string, never>; result: { maximized: boolean } };
  'window.close': { params: Record<string, never>; result: Record<string, never> };
  'window.startDrag': { params: Record<string, never>; result: Record<string, never> };
  'window.startResize': { params: { edge: 'top' | 'topleft' | 'topright' }; result: Record<string, never> };
  'window.devTools': { params: Record<string, never>; result: Record<string, never> };
  'project.layout.get': { params: Record<string, never>; result: { layout: JsonValue } };
  'project.layout.set': { params: { layout: JsonValue }; result: Record<string, never> };
  'dialog.openProject': { params: Record<string, never>; result: { file: string | null } };
  'dialog.pickFolder': { params: { initial?: string }; result: { folder: string | null } };
  'viewer.get': { params: Record<string, never>; result: ViewerSettings };
  'viewer.set': { params: Partial<ViewerSettings>; result: ViewerSettings };
  'viewer.pixel.get': { params: Record<string, never>; result: ViewerPixel };
  'ui.ready': { params: Record<string, never>; result: { protocol: number } };
  'app.info': { params: Record<string, never>; result: AppInfo };
  'app.ping': { params: unknown; result: { echo: unknown; uptimeMs: number } };
  'viewport.setRect': { params: ViewportRect; result: { width: number; height: number; visible: boolean; floating?: boolean } };
  'viewport.state': { params: Record<string, never>; result: { floating: boolean } };
  'viewport.float': { params: { floating: boolean; x?: number; y?: number; dpr?: number }; result: { floating: boolean } };
  'preview.open': {
    params: Partial<ViewerSettings> & { resource: string; mode?: 'window' | 'panel'; x?: number; y?: number; dpr?: number };
    result: { id: number };
  };
  'preview.setRect': { params: ViewportRect & { id: number }; result: Record<string, never> };
  'preview.set': { params: Partial<ViewerSettings> & { id: number }; result: ViewerSettings };
  'preview.close': { params: { id: number }; result: { previews: PreviewInfo[] } };
  'preview.list': { params: Record<string, never>; result: { previews: PreviewInfo[] } };
  'asset.list': { params: { dir: string; extensions?: string[] }; result: { files: string[] } };
  'asset.read': { params: { path: string }; result: { path: string; text: string } };
  'asset.write': { params: { path: string; text: string; create?: boolean }; result: { path: string } };
  'asset.templates': { params: Record<string, never>; result: { templates: AssetTemplate[] } };
  'asset.create': { params: { template: string; path: string; shader?: string; vs?: string }; result: { path: string; text: string; io?: string } };
  'asset.openExternal': { params: { path: string; app: 'default' | 'vscode'; line?: number }; result: { opened: boolean } };
  'shader.compile': {
    params: { path: string; text?: string; stage?: 'vs' | 'ps' | 'cs'; entry?: string; profile?: string };
    result: ShaderCompileResult;
  };
  'shader.usages': { params: { path: string }; result: { usages: ShaderUsage[] } };
  'shader.status': { params: Record<string, never>; result: { errors: ShaderStatus[] } };
}

// C++ → JS (studio.on)
export interface Events {
  log: LogEntry;
  'engine.status': EngineInfo;
  stats: FrameStats;
  'graph.changed': { revision: number };
  'project.changed': ProjectInfo;
  'edit.changed': EditState;
  'pipeline.changed': { id: string };
  'viewer.pixel': ViewerPixel;
  'preview.changed': { previews: PreviewInfo[] };
  'viewport.changed': { floating: boolean };
  'unsaved.changed': Unsaved;
  'app.closeRequested': Unsaved;
  'shader.status': ShaderStatus;
  'shader.reloaded': { path: string };
  'scene.changed': { revision: number; dirty: boolean };
  'scene.picked': { id: string };
  'gizmo.changed': GizmoState;
  'scene.gizmo': GizmoLive & { done: boolean };
  'viewport.key': { key: 'undo' | 'redo' | 'save' };
  'library.changed': Record<string, never>;
  'window.state': { maximized: boolean };
}
