declare namespace Cloudflare {
	interface GlobalProps {
		mainModule: typeof import('../src/worker');
		durableNamespaces: 'LimitsObject';
	}
}
