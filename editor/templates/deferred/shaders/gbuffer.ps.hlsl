// G-Buffer: アルベド (基本色 × テクスチャ × 物体の色) とワールドの法線、ライトリンクのマスクを書く。
//   下の値は物体ごと。モデルから取り込んだ値が入り、インスペクターの GBuffer の欄で変えられる
#include "common.hlsli"

cbuffer Params : register(b3)
{
	float4 baseColor;     // 基本色
	float  alphaCutoff;   // 0 より大きければ、アルファがこれより小さい所を描かない
};

Texture2D    baseColorMap : register(t0);
SamplerState gSampler     : register(s0);

struct PSIn
{
	float4 pos      : SV_Position;
	float3 worldPos : TEXCOORD0;
	float3 normal   : TEXCOORD1;
	float2 uv       : TEXCOORD2;
};

struct MRT
{
	float4 albedo : SV_Target0;
	float4 normal : SV_Target1;   // ワールドの法線を [0, 1] にしたもの
	uint   mask   : SV_Target2;   // ライトリンクのマスク
};

MRT main(PSIn i)
{
	const float4 c = baseColor * baseColorMap.Sample(gSampler, i.uv) * gColor;
	if (alphaCutoff > 0 && c.a < alphaCutoff)
		discard;
	MRT o;
	o.albedo = float4(c.rgb, 0);                               // a = 金属度
	o.normal = float4(normalize(i.normal) * 0.5 + 0.5, 0.6);   // w = 粗さ
	o.mask   = gLightMask.x;
	return o;
}
