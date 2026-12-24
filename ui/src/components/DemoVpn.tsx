import { useState } from 'react';
import { Icon } from './Icons';
import { Sheet } from './Sheet';

const sample = `# DEMO ONLY
# This sample cannot connect to a VPN.

[Demo]
Name = xln preview
Endpoint = vpn.invalid
Enabled = false
`;

export function DemoVpn({ onClose }: { onClose: () => void }) {
	const [showSample, setShowSample] = useState(false);
	return (
		<Sheet title="VPN demo" testId="demo-vpn" onClose={onClose}>
			{showSample ? (
				<>
					<p role="status">Sample configuration only. No money was sent and no VPN connection was created.</p>
					<pre className="mono" data-testid="demo-vpn-config"
						style={{ whiteSpace: 'pre-wrap', padding: 14, borderRadius: 12, background: 'var(--surface-2)' }}>{sample}</pre>
					<a className="btn primary" data-testid="demo-vpn-download" download="xln-vpn-demo.txt"
						href={`data:text/plain;charset=utf-8,${encodeURIComponent(sample)}`}>
						<Icon name="download" size={16} /> Download sample (.txt)
					</a>
				</>
			) : (
				<>
					<div className="kv">
						<span className="k">Simulated price</span>
						<span className="v num">1 test USDC</span>
					</div>
					<p className="note">Preview a sample VPN configuration on this device. Your balance stays unchanged. The file cannot connect to a VPN.</p>
					<button type="button" className="btn primary" data-testid="demo-vpn-confirm" onClick={() => setShowSample(true)}>
						Demo · Simulate payment
					</button>
				</>
			)}
		</Sheet>
	);
}
