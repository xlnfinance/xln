/** Keep the proof on the exact verified object. Neither a spread nor JSON carries the private field. */
export function provenance<P>() {
  const authority = Symbol();
  class Evidence {
    #proof: P;
    constructor(key: symbol, proof: P) {
      if (key !== authority) throw new Error('CUSTODY_EVIDENCE_INVALID');
      this.#proof = proof;
    }
    static read(value: unknown) {
      return value !== null && typeof value === 'object' && #proof in value ? value.#proof : undefined;
    }
  }
  return {
    read: Evidence.read,
    seal<T extends object>(data: T, proof: P): Readonly<T> {
      return Object.freeze(Object.assign(new Evidence(authority, proof), data));
    },
  };
}
