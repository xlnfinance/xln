export const FEATURED_DOC_IDS = [
  'readme',
  'intro',
  'core/uft',
  'core/jea-machines',
  'core/invariant',
  'core/clauses-and-books',
  'core/rjea-architecture',
  'constraints',
  'competitors',
  'glossary',
  'implementation/payment-spec',
  'recovery-watchtower-protocol',
];

export const SHORT_NAV_LABELS = {
  readme: 'Overview',
  todo: 'Release checklist',
  intro: 'Five-Minute Intro',
  'core/uft': 'Unified Financial Theory',
  'core/jea-machines': 'J / E / A Machines',
  'core/invariant': 'RCPAN Invariant',
  'core/clauses-and-books': 'Clauses & Books',
  'core/rjea-architecture': 'R → E → A → J Cascade',
  'core/qa': 'Questions & Answers',
  glossary: 'Canonical Glossary',
  constraints: 'Design Constraints',
  competitors: 'Comparative Analysis',
  'architecture/bilaterality': 'Bilaterality',
  'architecture/why-evm': 'Why Programmable Js',
  'architecture/contracts': 'On-Chain J-Modules',
  'architecture/hanko': 'Hanko Signatures',
  'money-domain': 'Money Domain',
  merkle: 'Merkle Storage',
  'protocol-codecs': 'Protocol Codecs',
  parallel: 'Worker Sharding',
  'implementation/payment-spec': 'Payment & HTLC Spec',
  'counterfactual-transformers': 'Clause Lab Boundary',
  'hashladder-registry-spec': 'HashLadder Registry',
  rebalance: 'Collateral Rebalance',
  lend: 'Lending & Facilities',
  'recovery-watchtower-protocol': 'Recovery & Watchtower',
  'watchtower-services': 'Watchtower Operations',
  'consensus-invariants': 'Consensus Invariants',
  'mainnet-engineering-principles': 'Engineering Principles',
  'security/dispute-two-arguments-spec': 'Dispute Arguments',
  'security/frozen-core': 'Frozen Core Policy',
  'security/external-audit-brief': 'External Audit Brief',
  'security-bounty': 'Security Bounty',
  'audit-protocol': 'Audit Protocol',
  fints: 'FinTS Safety Standard',
  'fintech-type-safety-protocol': 'Type Safety Protocol',
  'debugging/consensus-debugging-guide': 'Consensus Debugging',
  'mainnet-acceptance-gate': 'Mainnet Acceptance Gate',
  'testnet-flow-coverage': 'Testnet Flow Coverage',
  'research/provable-account-mechanisms': 'Provable Account Mechanisms',
  'research/btp-and-simplicity': 'BTP & Protocol Simplicity',
  'research/channel-protocol-shapes': 'Channel Protocol Shapes',
};

export const READING_PATHS = [
  {
    id: 'new-to-xln',
    title: 'New to xln',
    description: 'Overview, J/E/A decomposition, RCPAN invariant, Clauses, and the Runtime cascade.',
    items: [
      'readme',
      'intro',
      'core/uft',
      'core/jea-machines',
      'core/invariant',
      'core/clauses-and-books',
      'core/rjea-architecture',
      'constraints',
      'competitors',
    ],
  },
  {
    id: 'release-readiness',
    title: 'Release readiness',
    description: 'Current launch blockers and binary acceptance gates, separate from architecture specs.',
    items: ['todo', 'status', 'mainnet', 'mainnet-acceptance-gate', 'testnet-flow-coverage'],
  },
  {
    id: 'runtime-and-storage',
    title: 'Runtime and storage',
    description: 'Deterministic execution, authoritative WAL recovery, Merkle roots, and remote adapters.',
    items: ['core/rjea-architecture', 'runtime/overview', 'wal', 'merkle', 'radapter'],
  },
];

const SECTION_DEFS = [
  {
    id: 'start-here',
    title: 'Start here',
    description: 'The canonical architecture-first reading sequence.',
    kind: 'live',
    order: 0,
    items: [
      'readme',
      'intro',
      'core/uft',
      'core/jea-machines',
      'core/invariant',
      'core/clauses-and-books',
      'core/rjea-architecture',
      'glossary',
    ],
  },
  {
    id: 'theory',
    title: 'Theory',
    description: 'Economic constraints, bilaterality, programmable Jurisdictions, and comparative research.',
    kind: 'live',
    order: 1,
    items: [
      'core/qa',
      'constraints',
      'competitors',
      'architecture/bilaterality',
      'architecture/why-evm',
      'research/provable-account-mechanisms',
      'research/btp-and-simplicity',
      'research/channel-protocol-shapes',
    ],
  },
  {
    id: 'architecture',
    title: 'Architecture',
    description: 'On-chain J-modules, Hanko authority, numeric domains, state commitments, and worker sharding.',
    kind: 'live',
    order: 2,
    items: [
      'architecture/contracts',
      'architecture/hanko',
      'money-domain',
      'merkle',
      'protocol-codecs',
      'parallel',
    ],
  },
  {
    id: 'specs',
    title: 'Specifications',
    description: 'Mechanism-level financial, rebalance, lending, and non-custodial recovery specifications.',
    kind: 'live',
    order: 3,
    items: [
      'implementation/payment-spec',
      'hashladder-registry-spec',
      'rebalance',
      'lend',
      'recovery-watchtower-protocol',
      'watchtower-services',
      'counterfactual-transformers',
    ],
  },
  {
    id: 'runtime',
    title: 'Runtime and client',
    description: 'Runtime state, networking, storage, adapters, and client boundaries.',
    kind: 'live',
    order: 4,
    items: [
      'runtime/overview',
      'runtime/runtime',
      'runtime/entity',
      'runtime/entity-transactions',
      'runtime/account',
      'runtime/account-transactions',
      'runtime/jurisdiction',
      'runtime/jadapter',
      'runtime/networking',
      'runtime/storage',
      'runtime/recovery',
      'runtime/watchtower',
      'runtime/server',
      'runtime/protocol',
      'runtime/extensions',
      'wal',
      'radapter',
      'external-wallet-state',
    ],
  },
  {
    id: 'security',
    title: 'Security',
    description: 'Consensus invariants, dispute commitments, frozen-core rules, audit brief, and bounty scope.',
    kind: 'live',
    order: 5,
    items: [
      'consensus-invariants',
      'security/dispute-two-arguments-spec',
      'security/frozen-core',
      'security/external-audit-brief',
      'security-bounty',
      'mainnet-engineering-principles',
      'audit-protocol',
    ],
  },
  {
    id: 'ops',
    title: 'Operations and QA',
    description: 'Type-safety standards, debugging, QA cockpit, and deployment runbooks.',
    kind: 'live',
    order: 6,
    items: [
      'fints',
      'fintech-type-safety-protocol',
      'debug',
      'debugging/consensus-debugging-guide',
      'e2e-debug-protocol',
      'qa-cockpit',
      'deployment/deployment',
      'deployment/ops-runbook',
    ],
  },
  {
    id: 'launch-and-risk',
    title: 'Launch and risk',
    description: 'Current launch state and release criteria; never an architecture score.',
    kind: 'live',
    order: 7,
    items: ['todo', 'status', 'mainnet', 'mainnet-acceptance-gate', 'improvement-loop', 'xln1000', 'testnet-flow-coverage', 'roadmap'],
  },
  {
    id: 'evidence',
    title: 'Audit and release evidence',
    description: 'Dated or byte-specific evidence excluded from live architecture grounding.',
    kind: 'archive',
    order: 20,
    prefixes: ['audit/', 'releases/', 'evidence/', 'security/'],
  },
  {
    id: 'uncatalogued',
    title: 'Uncatalogued reference',
    description: 'Documents require explicit classification before becoming live authority.',
    kind: 'archive',
    order: 21,
  },
];

const SECTION_BY_ID = new Map(SECTION_DEFS.map(section => [section.id, section]));
const DOC_TO_SECTION = new Map();
const DOC_ORDER = new Map();

for (const section of SECTION_DEFS) {
  if (!section.items) continue;
  section.items.forEach((docId, index) => {
    DOC_TO_SECTION.set(docId, section.id);
    DOC_ORDER.set(docId, index);
  });
}

/** @param {string} value */
export function normalizeDocId(value) {
  return String(value || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\.md$/i, '')
    .replace(/^docs\//, '');
}

/** @param {string} sectionId */
export function getSectionMeta(sectionId) {
  return SECTION_BY_ID.get(sectionId) || null;
}

/** @param {string} sectionId */
export function getSectionOrder(sectionId) {
  return getSectionMeta(sectionId)?.order ?? 999;
}

/** @param {string} sectionId */
export function getSectionKind(sectionId) {
  return getSectionMeta(sectionId)?.kind || 'archive';
}

/** @param {string} docId */
export function getDocOrder(docId) {
  return DOC_ORDER.get(docId) ?? 999;
}

/** @param {string} docId */
export function isFeaturedDoc(docId) {
  return FEATURED_DOC_IDS.includes(docId);
}

/** @param {string} docId */
const isDatedEvidence = docId => /(?:^|\/)[^/]*\d{4}-\d{2}(?:-\d{2})?(?:$|\/)/.test(docId);

/** @param {string} docId */
export function classifyDoc(docId) {
  const normalized = normalizeDocId(docId);
  if (DOC_TO_SECTION.has(normalized)) return DOC_TO_SECTION.get(normalized);
  for (const section of SECTION_DEFS) {
    if (section.prefixes?.some(prefix => normalized.startsWith(prefix))) return section.id;
  }
  if (isDatedEvidence(normalized)) return 'evidence';
  return 'uncatalogued';
}

export function getSectionDefinitions() {
  return SECTION_DEFS.map(section => ({ ...section }));
}
