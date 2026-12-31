// ============================================================
//  editor/src/services/Scene.cpp
// ============================================================
#include "Scene.h"
#include "ProjectAssets.h"

#include <algorithm>
#include <cmath>
#include <functional>
#include <limits>
#include <unordered_map>

namespace Studio
{
	const SceneObject* SceneDesc::find(const std::string& id) const
	{
		for (const auto& o : objects) {
			if (o.id == id) {
				return &o;
			}
		}
		return nullptr;
	}

	namespace
	{
		template<size_t N>
		Json arr(const std::array<float, N>& a)
		{
			Json j = Json::array();
			for (float v : a) {
				j.push_back(v);
			}
			return j;
		}

		bool validId(const std::string& id)
		{
			if (id.empty() || id.size() > 64) {
				return false;
			}
			return std::all_of(id.begin(), id.end(), [](char c) {
				return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.';
			});
		}

		Matrix mul(const Matrix& a, const Matrix& b)
		{
			Matrix r {};
			for (int c = 0; c < 4; ++c) {
				for (int row = 0; row < 4; ++row) {
					float s = 0;
					for (int k = 0; k < 4; ++k) {
						s += a[k * 4 + row] * b[c * 4 + k];
					}
					r[c * 4 + row] = s;
				}
			}
			return r;
		}

		Matrix identity()
		{
			Matrix m {};
			m[0] = m[5] = m[10] = m[15] = 1;
			return m;
		}
	} // namespace

	Json sceneToJson(const SceneDesc& s)
	{
		Json objects = Json::array();
		for (const auto& o : s.objects) {
			Json j = {
				{ "id", o.id }, { "name", o.name }, { "model", o.model },
				{ "parent", o.parent.empty() ? Json(nullptr) : Json(o.parent) },
				{ "position", arr(o.position) }, { "rotation", arr(o.rotation) }, { "scale", arr(o.scale) },
				{ "visible", o.visible }, { "color", arr(o.color) },
			};
			if (!o.materials.empty()) {
				j["materials"] = o.materials;
			}
			if (o.light) {
				Json l = { { "type", o.light->type }, { "params", o.light->params.is_object() ? o.light->params : Json::object() } };
				if (!o.light->links.empty()) {
					l["links"] = o.light->links;
				}
				if (!o.light->excludePasses.empty()) {
					l["excludePasses"] = o.light->excludePasses;
				}
				if (!(o.light->shadow == SceneShadow{})) {
					const SceneShadow& sh = o.light->shadow;
					// float のまま書くと 0.0010000000474974513 のようになるので、6 桁に丸めて double で書く
					auto r = [](float v) { return std::round(static_cast<double>(v) * 1e6) / 1e6; };
					l["shadow"] = { { "enabled", sh.enabled }, { "bias", r(sh.bias) }, { "normalBias", r(sh.normalBias) }, { "softness", r(sh.softness) } };
				}
				j["light"] = std::move(l);
			}
			if (!o.castShadow) {
				j["castShadow"] = false;
			}
			if (o.layers) {
				j["layers"] = *o.layers;
			}
			if (!o.slotLayers.empty()) {
				j["slotLayers"] = o.slotLayers;
			}
			if (!o.nodeParams.empty()) {
				j["nodeParams"] = o.nodeParams;
			}
			if (!o.slotNodeParams.empty()) {
				j["slotNodeParams"] = o.slotNodeParams;
			}
			objects.push_back(std::move(j));
		}
		Json j = { { "version", s.version }, { "objects", objects } };
		if (!s.editor.is_null()) {
			j["editor"] = s.editor;
		}
		return j;
	}

	bool sceneFromJson(const Json& json, SceneDesc& out, SceneDiagnostics& diag)
	{
		const size_t before = diag.errors.size();
		if (!json.is_object()) {
			return diag.errors.push_back("(root): オブジェクトが必要です"), false;
		}
		SceneDesc s;
		for (const auto& [key, v] : json.items()) {
			if (key == "version") {
				if (!v.is_number_integer()) {
					diag.errors.push_back("version: 整数が必要です");
				} else if ((s.version = v.get<int>()) > k_SceneVersion) {
					diag.warnings.push_back("version: 新しい形式のシーンです。知らない項目は無視します");
				}
			} else if (key == "editor") {
				s.editor = v;
			} else if (key == "objects") {
				if (!v.is_array()) { diag.errors.push_back("objects: 配列が必要です"); continue; }
				for (size_t i = 0; i < v.size(); ++i) {
					const Json& jo = v[i];
					const std::string at = "objects[" + std::to_string(i) + "]";
					if (!jo.is_object()) { diag.errors.push_back(at + ": オブジェクトが必要です"); continue; }
					SceneObject o;
					auto str = [&](const Json& x, const char* k, std::string& dst) {
						if (x.is_string()) {
							dst = x.get<std::string>();
						} else {
							diag.errors.push_back(at + "." + k + ": 文字列が必要です");
						}
					};
					auto vec = [&](const Json& x, const char* k, auto& dst) {
						if (!x.is_array() || x.size() != dst.size()) {
							diag.errors.push_back(at + "." + k + ": " + std::to_string(dst.size()) + " 個の数の配列が必要です");
							return;
						}
						for (size_t n = 0; n < dst.size(); ++n) {
							if (!x[n].is_number()) { diag.errors.push_back(at + "." + k + ": 数が必要です"); return; }
							dst[n] = x[n].get<float>();
							if (!std::isfinite(dst[n])) {
								diag.errors.push_back(at + "." + k + ": 有限の数が必要です");
								return;
							}
						}
					};
					for (const auto& [k, x] : jo.items()) {
						if (k == "id") {
							str(x, "id", o.id);
						} else if (k == "name") {
							str(x, "name", o.name);
						} else if (k == "model") {
							str(x, "model", o.model);
						} else if (k == "parent") {
							if (!x.is_null()) { str(x, "parent", o.parent); }
						} else if (k == "position") {
							vec(x, "position", o.position);
						} else if (k == "rotation") {
							vec(x, "rotation", o.rotation);
						} else if (k == "scale") {
							vec(x, "scale", o.scale);
						} else if (k == "color") {
							vec(x, "color", o.color);
						} else if (k == "visible") {
							if (x.is_boolean()) {
								o.visible = x.get<bool>();
							} else {
								diag.errors.push_back(at + ".visible: 真偽値が必要です");
							}
						} else if (k == "materials") {
							if (!x.is_object()) {
								diag.errors.push_back(at + ".materials: オブジェクト ({ スロット: マテリアルのファイル }) が必要です");
								continue;
							}
							for (const auto& [slot, path] : x.items()) {
								if (path.is_null()) { continue; }   // 割り当てなし (取り込んだ値)
								if (!path.is_string() || path.get<std::string>().empty()) {
									diag.errors.push_back(at + ".materials." + slot + ": マテリアルのファイルのパス (文字列) が必要です");
								} else {
									o.materials[slot] = path.get<std::string>();
								}
							}
						} else if (k == "light") {
							if (!x.is_object()) { diag.errors.push_back(at + ".light: オブジェクトが必要です"); continue; }
							SceneLight l;
							for (const auto& [lk, lv] : x.items()) {
								if (lk == "type") {
									if (lv.is_string() && !lv.get<std::string>().empty()) {
										l.type = lv.get<std::string>();
									} else {
										diag.errors.push_back(at + ".light.type: ライトの種類 (文字列) が必要です");
									}
								} else if (lk == "params") {
									if (lv.is_object()) {
										l.params = lv;
									} else {
										diag.errors.push_back(at + ".light.params: オブジェクトが必要です");
									}
								} else if (lk == "shadow") {
									if (!lv.is_object()) {
										diag.errors.push_back(at + ".light.shadow: オブジェクトが必要です");
										continue;
									}
									for (const auto& [sk, sv] : lv.items()) {
										auto num = [&](float& dst) {
											if (sv.is_number() && std::isfinite(sv.get<float>())) {
												dst = sv.get<float>();
											} else {
												diag.errors.push_back(at + ".light.shadow." + sk + ": 数が必要です");
											}
										};
										if (sk == "enabled") {
											if (sv.is_boolean()) {
												l.shadow.enabled = sv.get<bool>();
											} else {
												diag.errors.push_back(at + ".light.shadow.enabled: 真偽値が必要です");
											}
										} else if (sk == "bias") {
											num(l.shadow.bias);
										} else if (sk == "normalBias") {
											num(l.shadow.normalBias);
										} else if (sk == "softness") {
											num(l.shadow.softness);
										} else {
											diag.warnings.push_back(at + ".light.shadow." + sk + ": 知らないキーなので無視します");
										}
									}
								} else if (lk == "links" || lk == "excludePasses") {
									if (!lv.is_array()) {
										diag.errors.push_back(at + ".light." + lk + ": 文字列の配列が必要です");
										continue;
									}
									for (const Json& id : lv) {
										if (id.is_string()) {
											(lk == "links" ? l.links : l.excludePasses).push_back(id.get<std::string>());
										} else {
											diag.errors.push_back(at + ".light." + lk + ": 文字列が必要です");
										}
									}
								} else {
									diag.warnings.push_back(at + ".light." + lk + ": 知らないキーなので無視します");
								}
							}
							o.light = std::move(l);
						} else if (k == "castShadow") {
							if (x.is_boolean()) {
								o.castShadow = x.get<bool>();
							} else {
								diag.errors.push_back(at + ".castShadow: 真偽値が必要です");
							}
						} else if (k == "layers" || k == "slotLayers") {
							// 名前の配列 (空の文字列は不可)
							auto names = [&](const Json& a, const std::string& where, std::vector<std::string>& dst) {
								if (!a.is_array()) {
									return void(diag.errors.push_back(where + ": 描画レイヤーの名前の配列が必要です"));
								}
								for (const Json& n : a) {
									if (n.is_string() && !n.get<std::string>().empty()) {
										dst.push_back(n.get<std::string>());
									} else {
										diag.errors.push_back(where + ": 空でない文字列が必要です");
									}
								}
							};
							if (k == "layers") {
								std::vector<std::string> list;
								names(x, at + ".layers", list);
								o.layers = std::move(list);
							} else if (!x.is_object()) {
								diag.errors.push_back(at + ".slotLayers: オブジェクト ({ スロット: [レイヤー] }) が必要です");
							} else {
								for (const auto& [slot, a] : x.items()) {
									names(a, at + ".slotLayers." + slot, o.slotLayers[slot]);
								}
							}
						} else if (k == "nodeParams" || k == "slotNodeParams") {
							// { layer: { 変数: 値 } }。値は数 / 数の配列 / 真偽値 / 文字列 ("asset:<ID>") / null
							auto values = [&](const Json& v, const std::string& where) -> bool {
								if (!v.is_object()) {
									diag.errors.push_back(where + ": オブジェクト ({ 変数: 値 }) が必要です");
									return false;
								}
								for (const auto& [name, val] : v.items()) {
									bool ok = val.is_null() || val.is_number() || val.is_boolean() || val.is_string();
									if (val.is_array()) {
										ok = true;
										for (const Json& e : val) { ok = ok && (e.is_number() || e.is_boolean()); }
									}
									if (!ok) {
										diag.errors.push_back(where + "." + name + ": 数 / 数の配列 / 真偽値 / \"asset:<ID>\" が必要です");
										return false;
									}
								}
								return true;
							};
							if (!x.is_object()) {
								diag.errors.push_back(at + "." + k + ": オブジェクトが必要です");
								continue;
							}
							for (const auto& [a, pv] : x.items()) {
								if (k == "nodeParams") {
									if (values(pv, at + ".nodeParams." + a)) { o.nodeParams[a] = pv; }
									continue;
								}
								if (!pv.is_object()) {
									diag.errors.push_back(at + ".slotNodeParams." + a + ": { layer: { 変数: 値 } } が必要です");
									continue;
								}
								for (const auto& [layer, lv] : pv.items()) {
									if (values(lv, at + ".slotNodeParams." + a + "." + layer)) {
										o.slotNodeParams[a][layer] = lv;
									}
								}
							}
						} else if (k == "layer") {   // M5-2 の仮の項目 (M5-4 でマテリアルパスに置き換えた)。読み飛ばす
						} else {
							diag.warnings.push_back(at + "." + k + ": 知らないキーなので無視します");
						}
					}
					if (!validId(o.id)) {
						diag.errors.push_back(at + ".id: 英数字と - _ . の 1〜64 文字が必要です (" + o.id + ")");
					}
					if (!o.light && o.model != "builtin:cube" && !assetIdOfModel(o.model)) {
						diag.warnings.push_back(at + ".model: 知らないモデル (" + o.model + ")。builtin:cube か asset:<ID> を描きます");
					}
					s.objects.push_back(std::move(o));
				}
			} else {
				diag.warnings.push_back(key + ": 知らないキーなので無視します");
			}
		}

		// id の重複、親の存在と循環
		std::unordered_map<std::string, size_t> index;
		for (size_t i = 0; i < s.objects.size(); ++i) {
			if (!index.emplace(s.objects[i].id, i).second) {
				diag.errors.push_back("objects[" + std::to_string(i) + "].id: 重複しています (" + s.objects[i].id + ")");
			}
		}
		for (size_t i = 0; i < s.objects.size(); ++i) {
			const std::string& p = s.objects[i].parent;
			if (p.empty()) {
				continue;
			}
			if (!index.count(p)) {
				diag.errors.push_back("objects[" + std::to_string(i) + "].parent: ありません (" + p + ")");
				continue;
			}
			// 親をたどって自分に戻ったら循環
			std::string cur = p;
			for (size_t steps = 0; !cur.empty() && steps <= s.objects.size(); ++steps) {
				if (cur == s.objects[i].id) {
					diag.errors.push_back("objects[" + std::to_string(i) + "].parent: 親子が循環しています (" + s.objects[i].id + ")");
					break;
				}
				auto it = index.find(cur);
				cur = it == index.end() ? std::string() : s.objects[it->second].parent;
			}
		}
		if (diag.errors.size() != before) {
			return false;
		}
		out = std::move(s);
		return true;
	}

	Matrix localMatrix(const SceneObject& o)
	{
		const float k = 3.14159265358979f / 180.0f;
		const float cx = std::cos(o.rotation[0] * k), sx = std::sin(o.rotation[0] * k);
		const float cy = std::cos(o.rotation[1] * k), sy = std::sin(o.rotation[1] * k);
		const float cz = std::cos(o.rotation[2] * k), sz = std::sin(o.rotation[2] * k);
		Matrix rx = identity(), ry = identity(), rz = identity(), t = identity(), s = identity();
		rx[5] = cx;  rx[6] = sx;  rx[9] = -sx; rx[10] = cx;
		ry[0] = cy;  ry[2] = -sy; ry[8] = sy;  ry[10] = cy;
		rz[0] = cz;  rz[1] = sz;  rz[4] = -sz; rz[5] = cz;
		t[12] = o.position[0]; t[13] = o.position[1]; t[14] = o.position[2];
		s[0] = o.scale[0]; s[5] = o.scale[1]; s[10] = o.scale[2];
		return mul(t, mul(rz, mul(ry, mul(rx, s))));
	}

	std::vector<Matrix> worldMatrices(const SceneDesc& scene)
	{
		const size_t n = scene.objects.size();
		std::unordered_map<std::string, size_t> index;
		for (size_t i = 0; i < n; ++i) {
			index.emplace(scene.objects[i].id, i);
		}
		std::vector<Matrix> out(n);
		std::vector<int>    state(n, 0);   // 0 = まだ、1 = 計算中、2 = 済み
		std::function<const Matrix&(size_t)> world = [&](size_t i) -> const Matrix& {
			if (state[i] == 2) {
				return out[i];
			}
			state[i] = 1;
			Matrix m = localMatrix(scene.objects[i]);
			const auto it = index.find(scene.objects[i].parent);
			if (it != index.end() && state[it->second] != 1) {   // 循環していても止まる
				m = mul(world(it->second), m);
			}
			out[i]   = m;
			state[i] = 2;
			return out[i];
		};
		for (size_t i = 0; i < n; ++i) {
			world(i);
		}
		return out;
	}

	std::vector<bool> effectiveVisibility(const SceneDesc& scene)
	{
		std::unordered_map<std::string, const SceneObject*> byId;
		for (const auto& o : scene.objects) {
			byId.emplace(o.id, &o);
		}
		std::vector<bool> out;
		for (const auto& o : scene.objects) {
			bool v = o.visible;
			const SceneObject* cur = &o;
			for (size_t steps = 0; v && !cur->parent.empty() && steps <= scene.objects.size(); ++steps) {
				auto it = byId.find(cur->parent);
				if (it == byId.end()) { break; }
				cur = it->second;
				v   = cur->visible;
			}
			out.push_back(v);
		}
		return out;
	}

	std::vector<std::string> drawLayersOf(const SceneObject& o, const std::string& slot)
	{
		if (const auto it = o.slotLayers.find(slot); it != o.slotLayers.end()) {
			return it->second;
		}
		if (o.layers) {
			return *o.layers;
		}
		return { k_DefaultDrawLayer };
	}

	SceneDesc defaultScene()
	{
		SceneDesc s;
		const float palette[5][3] = {
			{ 0.80f, 0.36f, 0.20f }, { 0.25f, 0.55f, 0.80f }, { 0.35f, 0.70f, 0.40f },
			{ 0.85f, 0.75f, 0.30f }, { 0.60f, 0.45f, 0.75f },
		};
		SceneObject center;
		center.id       = "center";
		center.name     = "Center";
		center.position = { 0, 1.5f, 0 };
		center.scale    = { 3, 3, 3 };
		center.color    = { 0.92f, 0.55f, 0.30f, 1 };
		s.objects.push_back(center);
		for (int z = -3; z <= 3; ++z) {
			for (int x = -3; x <= 3; ++x) {
				if (x == 0 && z == 0) {
					continue;
				}
				const float h = 0.6f + 1.4f * (0.5f + 0.5f * std::sin(x * 1.3f + z * 0.7f));
				const float* c = palette[(x + z + 12) % 5];
				SceneObject o;
				o.id       = "cube_" + std::to_string(x + 3) + "_" + std::to_string(z + 3);
				o.name     = "Cube (" + std::to_string(x) + ", " + std::to_string(z) + ")";
				o.position = { x * 3.0f, h * 0.5f, z * 3.0f };
				o.scale    = { 1.4f, h, 1.4f };
				o.color    = { c[0], c[1], c[2], 1 };
				s.objects.push_back(std::move(o));
			}
		}
		// 影を受ける地面 (上の面は y = -0.01。グリッドの線 (y = 0) が隠れないように少し下げる)
		SceneObject ground;
		ground.id       = "ground";
		ground.name     = "Ground";
		ground.position = { 0, -0.06f, 0 };
		ground.scale    = { 42, 0.1f, 42 };
		ground.color    = { 0.42f, 0.43f, 0.45f, 1 };
		s.objects.push_back(std::move(ground));
		// 今までの固定の光 (向き (-0.45, -1, -0.3)、色 (1, 0.96, 0.9)) と同じ平行光源。影を落とす
		SceneObject sun;
		sun.id       = "sun";
		sun.name     = "Sun";
		sun.model    = "";
		sun.position = { 0, 8, 0 };
		sun.rotation = { -61.6f, 56.3f, 0 };
		SceneLight light;
		light.type   = "directional";
		light.params = { { "color", { 1.0, 0.96, 0.9 } }, { "intensity", 1.0 } };
		light.shadow.enabled = true;
		sun.light    = std::move(light);
		s.objects.push_back(std::move(sun));
		return s;
	}

	LightLinks computeLightLinks(const SceneDesc& scene)
	{
		LightLinks out;
		const size_t n = scene.objects.size();
		out.objectMasks.assign(n, 0);
		out.lightMasks.assign(n, 0);
		std::unordered_map<std::string, size_t> index;
		for (size_t i = 0; i < n; ++i) {
			index[scene.objects[i].id] = i;
		}
		// 物体 i が id (やその子孫) に含まれるか: 親をたどる
		auto within = [&](size_t i, const std::string& root) {
			std::string cur = scene.objects[i].id;
			for (size_t guard = 0; guard <= n && !cur.empty(); ++guard) {
				if (cur == root) {
					return true;
				}
				const auto it = index.find(cur);
				if (it == index.end()) {
					break;
				}
				cur = scene.objects[it->second].parent;
			}
			return false;
		};
		uint32_t next = 0;
		for (size_t li = 0; li < n; ++li) {
			const SceneObject& lo = scene.objects[li];
			if (!lo.light) {
				continue;
			}
			if (lo.light->links.empty()) {
				out.lightMasks[li] = k_LightMaskAll;
				continue;
			}
			for (const auto& id : lo.light->links) {
				if (!index.count(id)) {
					out.warnings.push_back(lo.id + ": ライトリンクの物体 '" + id + "' がありません");
				}
			}
			if (next >= 32) {
				out.lightMasks[li] = k_LightMaskAll;
				out.warnings.push_back(lo.id + ": ライトリンクは 32 個のライトまでです。このライトはすべての物体を照らします");
				continue;
			}
			const uint32_t bit = 1u << next++;
			out.lightMasks[li] = bit;
			for (size_t i = 0; i < n; ++i) {
				if (!scene.objects[i].light) {
					for (const auto& id : lo.light->links) {
						if (within(i, id)) {
							out.objectMasks[i] |= bit;
							break;
						}
					}
				}
			}
		}
		return out;
	}

	std::array<float, 3> lightDirection(const Matrix& m)
	{
		std::array<float, 3> d = { -m[8], -m[9], -m[10] };   // 3 列目 (ローカルの Z) の反対
		const float len = std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
		if (len <= 1e-12f) {
			return { 0, -1, 0 };
		}
		for (float& x : d) { x /= len; }
		return d;
	}

	std::array<float, 3> transformPoint(const Matrix& m, const std::array<float, 3>& p)
	{
		float r[4] = {};
		for (int row = 0; row < 4; ++row) {
			r[row] = m[row] * p[0] + m[4 + row] * p[1] + m[8 + row] * p[2] + m[12 + row];
		}
		const float w = std::fabs(r[3]) > 1e-12f ? r[3] : 1.0f;
		return { r[0] / w, r[1] / w, r[2] / w };
	}

	Matrix directionalShadowMatrix(const std::array<float, 3>& direction, const std::vector<Matrix>& boxes)
	{
		Matrix id {};
		id[0] = id[5] = id[10] = id[15] = 1;
		if (boxes.empty()) {
			return id;
		}
		auto dot   = [](const std::array<float, 3>& a, const std::array<float, 3>& b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; };
		auto cross = [](const std::array<float, 3>& a, const std::array<float, 3>& b) {
			return std::array<float, 3>{ a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0] };
		};
		auto norm = [&](std::array<float, 3> v) {
			const float l = std::sqrt(dot(v, v));
			if (l > 1e-12f) { for (float& x : v) { x /= l; } }
			return v;
		};
		// 光の座標系: 前 = -z = direction。上は y (ほぼ真上 / 真下の光なら x)
		const std::array<float, 3> f = norm(direction);
		const std::array<float, 3> up = std::fabs(f[1]) > 0.99f ? std::array<float, 3>{ 1, 0, 0 } : std::array<float, 3>{ 0, 1, 0 };
		const std::array<float, 3> s = norm(cross(f, up));
		const std::array<float, 3> u = cross(s, f);
		Matrix view {};   // 行 = s, u, -f (原点は世界の原点。平行移動は射影の範囲で吸収する)
		view[0] = s[0]; view[4] = s[1]; view[8]  = s[2];
		view[1] = u[0]; view[5] = u[1]; view[9]  = u[2];
		view[2] = -f[0]; view[6] = -f[1]; view[10] = -f[2];
		view[15] = 1;
		float lo[3] = { 1e30f, 1e30f, 1e30f }, hi[3] = { -1e30f, -1e30f, -1e30f };
		for (const Matrix& b : boxes) {
			for (int c = 0; c < 8; ++c) {
				const auto w = transformPoint(b, { (c & 1) ? 0.5f : -0.5f, (c & 2) ? 0.5f : -0.5f, (c & 4) ? 0.5f : -0.5f });
				const auto v = transformPoint(view, w);
				for (int k = 0; k < 3; ++k) { lo[k] = std::min(lo[k], v[k]); hi[k] = std::max(hi[k], v[k]); }
			}
		}
		// 縁で切れないよう少し広げる
		for (int k = 0; k < 3; ++k) {
			const float pad = std::max((hi[k] - lo[k]) * 0.02f, 0.05f);
			lo[k] -= pad; hi[k] += pad;
		}
		// 正射影: x, y → -1〜1、z (光の座標で -f 向きが正) は近い (hi) → 0、遠い (lo) → 1
		Matrix proj {};
		proj[0]  = 2.0f / (hi[0] - lo[0]);
		proj[5]  = 2.0f / (hi[1] - lo[1]);
		proj[10] = 1.0f / (lo[2] - hi[2]);
		proj[12] = -(hi[0] + lo[0]) / (hi[0] - lo[0]);
		proj[13] = -(hi[1] + lo[1]) / (hi[1] - lo[1]);
		proj[14] = -hi[2] / (lo[2] - hi[2]);
		proj[15] = 1;
		Matrix out {};
		for (int c = 0; c < 4; ++c) {
			for (int r = 0; r < 4; ++r) {
				float acc = 0;
				for (int k = 0; k < 4; ++k) {
					acc += proj[k * 4 + r] * view[c * 4 + k];
				}
				out[c * 4 + r] = acc;
			}
		}
		return out;
	}

	std::string uniqueObjectId(const SceneDesc& scene, const std::string& prefix)
	{
		for (int n = 1;; ++n) {
			std::string id = prefix + "-" + std::to_string(n);
			if (!scene.find(id)) {
				return id;
			}
		}
	}

	int pickObject(const SceneDesc& scene, const std::vector<Matrix>& world, const std::array<float, 3>& origin, const std::array<float, 3>& dir)
	{
		const std::vector<bool> visible = effectiveVisibility(scene);
		int   best  = -1;
		float bestT = std::numeric_limits<float>::max();
		for (size_t i = 0; i < scene.objects.size() && i < world.size(); ++i) {
			if (!visible[i]) {
				continue;
			}
			const Matrix& m = world[i];
			// ワールドの光線を、箱の軸 (行列の列) に沿ったスラブで判定する (回転と拡大を含む平行六面体)
			const float c[3] = { m[12], m[13], m[14] };
			float tmin = 0, tmax = std::numeric_limits<float>::max();
			bool  hit  = true;
			for (int a = 0; a < 3 && hit; ++a) {
				const float ax[3] = { m[a * 4 + 0], m[a * 4 + 1], m[a * 4 + 2] };   // 箱の a 軸 (長さ = 拡大)
				const float len2  = ax[0] * ax[0] + ax[1] * ax[1] + ax[2] * ax[2];
				if (len2 < 1e-12f) { hit = false; break; }
				// 面 n·x = n·c ± 0.5 * len2 (n = ax)
				const float nd = ax[0] * dir[0] + ax[1] * dir[1] + ax[2] * dir[2];
				const float no = ax[0] * (origin[0] - c[0]) + ax[1] * (origin[1] - c[1]) + ax[2] * (origin[2] - c[2]);
				const float h  = 0.5f * len2;
				if (std::fabs(nd) < 1e-12f) {
					if (no < -h || no > h) { hit = false; }
					continue;
				}
				float t1 = (-h - no) / nd, t2 = (h - no) / nd;
				if (t1 > t2) { std::swap(t1, t2); }
				tmin = std::max(tmin, t1);
				tmax = std::min(tmax, t2);
				if (tmin > tmax) { hit = false; }
			}
			if (hit && tmin < bestT) {
				bestT = tmin;
				best  = static_cast<int>(i);
			}
		}
		return best;
	}
	const Json& objectNodeParams(const SceneObject& o, const std::string& layer)
	{
		static const Json none;
		const auto it = o.nodeParams.find(layer);
		return it != o.nodeParams.end() ? it->second : none;
	}

	const Json& slotNodeParams(const SceneObject& o, const std::string& slot, const std::string& layer)
	{
		static const Json none;
		const auto s = o.slotNodeParams.find(slot);
		if (s == o.slotNodeParams.end()) {
			return none;
		}
		const auto it = s->second.find(layer);
		return it != s->second.end() ? it->second : none;
	}
} // namespace Studio
