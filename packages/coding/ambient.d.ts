// What the coding code (and the Forge and server code built on it) names but Node's types do not declare: a Durable Object's SQL storage (`@pim/coding`'s stores are written against
// it) and the Fetch and Web Crypto types of a Workers-style runtime. Pim runs on Node, whose own types cover the values; these stand in for the few names, so the packages
// typecheck without a runtime's generated type definitions. The packages that compile this code list this file in their tsconfig.
declare interface SqlStorage {
	exec<T = any>(query: string, ...bindings: any[]): { toArray(): T[]; one(): T; rowsWritten: number; [Symbol.iterator](): Iterator<T> };
}
declare type SqlStorageValue = ArrayBuffer | string | number | null;
declare type RequestInfo = string | URL | Request;
declare type BodyInit = NonNullable<RequestInit["body"]>;
declare type CryptoKey = import("node:crypto").webcrypto.CryptoKey;
declare type CryptoKeyPair = import("node:crypto").webcrypto.CryptoKeyPair;
declare type BufferSource = ArrayBufferView | ArrayBuffer;
declare interface DurableObjectNamespace {
	getByName(name: string): any;
}
