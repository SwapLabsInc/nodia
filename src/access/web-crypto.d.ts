// The protocol library also runs in browsers, where the DOM library supplies these names.
type CryptoKeyPair = import('node:crypto').webcrypto.CryptoKeyPair
type KeyUsage = import('node:crypto').webcrypto.KeyUsage
