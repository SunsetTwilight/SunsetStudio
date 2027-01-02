// 影のパス: 深さだけを書く (色の出力はない)。髪や葉のように、アルファで抜いた所は影も抜く。
//   下の値は物体ごと。モデルから取り込んだ値が入り、インスペクターの Shadow の欄で変えられる
#include "common.hlsli"

cbuffer Params : register(b3)
{
	float4 baseColor;     // 基本色
	float  alphaCutoff;   // 0 より大きければ、アルファがこれより小さい所の影を落とさない
};

Texture2D    baseColorMap : register(t0);
SamplerState gSampler     : register(s0);

void main(float4 pos : SV_Position, float2 uv : TEXCOORD0)
{
	const float a = baseColor.a * baseColorMap.Sample(gSampler, uv).a * gColor.a;
	if (alphaCutoff > 0 && a < alphaCutoff)
		discard;
}
