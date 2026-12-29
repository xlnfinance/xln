/** Units for the published bytes. A dropped file can have the same name and a different registry. */
import { sha256 } from 'ethers';
import type { RecordingCatalog } from './recordings';

type Unit = { symbol: string; decimals: number };

const listed = (...units: Array<[string, number]>): Unit[] =>
	units.map(([symbol, decimals]) => ({ symbol, decimals }));

// Freeze the registration order at capture time. Runtime defaults can change independently of a recording.
// The standard scenarios use defaultTokensForJurisdiction. The stand also has the two Tron tokens.
const standard = listed(['USDC', 6], ['WETH', 18], ['USDT', 6]);
const stand = [...standard, ...listed(['TRX', 6], ['SUN', 18])];
// live-registration-setup.ts asserts these four local ids and units against the committed registry.
const registration = listed(['USDT', 6], ['WETH', 18], ['LRA', 6], ['LRB', 8]);

// When publishing a replacement, verify its registry before adding its SHA-256 here.
const published = new Map<string, readonly Unit[]>([
	['0xba7e2bb9e4b290cc43eec6fcee4908990ac81ef46daef5d0bc3daebb2088da24', standard], // ahb
	['0xf2b630c08ade867c305da63ad16bc7e92941fc70fe0df0d14bec98f009035ff1', standard], // bank-default
	['0xfd64b2ed3113b98caf9b70c77a93245893e598050874e7a43aa38771f2ca7355', standard], // dispute-lifecycle
	['0xe22d764f837b2434633009dbb939b48d8e60b6533cf61f7907f0f9dda50cd71f', standard], // dispute-transformer
	['0x04f9223a302d73ffe59370c71e3f13233349dbe89a4b4f9d722c1167c1c959f5', standard], // grid
	['0x030c1ac02c1cbcaaad1db88da149d9a8d7d71e70d014e819a94754c8936aca78', standard], // htlc-4hop
	['0x30293738e07bf8886e69e5953ec9a5c653d38f82546a12ca09b41b6a412187df', standard], // htlc-ack-recovery
	['0x230d4069a6a4c666dc3d420ad6ba893f9f9eb160d669b402ef37184ef096ee03', standard], // htlc-lazy
	['0x55f167e0ed7b345b5fe70e2802256639b00e1e3e8f155cb5d03e9fabcf271582', standard], // hub-preserved-reserve-refill
	['0xadbbe38493636a53bdf8bf1b6ca33082c34b65bbc472948b3462f44f98c644e6', standard], // hub-quiesce-offline-peer
	['0x6f3e47adff70f56d607e43a8c98200d447726ecf16a8c94e1f4a5269d8de36a8', standard], // lending-after-deadline
	['0x4838d300d05f292a80f65436ae914b7d3ddd0d11e268084d159fe1fad94397e4', standard], // lending-before-deadline
	['0xe5884c928392c9f31b0ec87a3bdd3b454eeaebeae355dc565c944e1d26dd4d4a', standard], // lending-lifecycle
	['0x26dad5408a3b9bddb617745ed2cfb82b3b6a923dcfe8a63d3560c1a506f387e0', registration], // live-registration
	['0xc5e525c95a0887026097b16a74fbd27760be8637354bd88f3d4f4f478c1aa518', standard], // lock-ahb
	['0xe05025f9f2b3a9fddf5708f796feedd5f25cc6114ff92cb77c2c965ad725e19f', standard], // multi-sig
	['0xcb63bd5cf3c6e582aa313c23fbbc69b12b8b6b0d5e31ae41706c1fc2e2e79812', stand], // payments-100
	['0xde23480564ef4a5299be1b2ab031790f7c11af30ca963a1ca0a69ed6bdd378a4', stand], // payments-20
	['0xa17ed8686bc7421312f30fb5e675b20d0ba37d12d85f2140e9b60921b6d14106', standard], // processbatch
	['0xb7e2db15bdfc498ff99369a3c242d4c15b68703e5e46a6c6762580fb46e07162', standard], // rapid-fire
	['0x20962ce615576dcfe267d5d391e5d3bd5041568bedfbe95a591279ee392163ac', standard], // rebalance
	['0x800d7249dc191c5b5cc1576baf4aff2e38a8969caaae79357016b7fe1d279e94', standard], // settle
	['0x5e0d39ebffa8989952aff4cb6a52d4e3dc64ee8397d14ad1ae641f97f8ab4343', standard], // settle-rebalance
	['0x15d17889b2631978df2e3090709c0dc6867f53adf9f7f7fa81d55dd26139f6c8', standard], // swap
	['0xc3cf3ad5c05ccb9031d218f8edca84a75feacbe4c4d607c5a23aa1d096a92b47', stand], // swap-between-networks
	['0xa4f5c81ae1710e95c7278304ad0c3a68d5ab59663d34235b662731f0b272015e', standard], // swap-market
	['0xd26c6e47675480132aebeab23dd3c07ad488820d6489e7fb7461da4d16bf6eba', standard], // wallet-away
]);

export function publishedCatalog(bytes: Uint8Array): RecordingCatalog | undefined {
	const units = published.get(sha256(bytes));
	return units && new Map(units.map((unit, index) => [index + 1, { ...unit }]));
}
