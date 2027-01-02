// 影のパス (光の視点で深さを書く) の頂点シェーダー。
// フレームの定数 (b1) の gViewProj は、パスの view "shadow" で光の視点になる
#include "common.hlsli"

struct VSOut
{
	float4 pos : SV_Position;
	float2 uv  : TEXCOORD0;
};

VSOut main(float3 pos : POSITION, float2 uv : TEXCOORD0)
{
	VSOut o;
	o.pos = mul(gViewProj, mul(gWorld, float4(pos, 1)));
	o.uv  = uv;
	return o;
}
