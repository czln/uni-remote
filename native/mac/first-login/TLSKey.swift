import CryptoKit
import Foundation
import Security

// CryptoKit decodes the app's PKCS#8 P-256 PEM. SecKey expects X9.63 for EC.
// The conversion is in memory only and never persists an identity.
@_cdecl("URCreateTLSKey")
public func createTLSKey(_ pem: CFString) -> Unmanaged<SecKey>? {
    guard let key = try? P256.Signing.PrivateKey(pemRepresentation: pem as String) else { return nil }
    let attributes = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
                      kSecAttrKeyClass: kSecAttrKeyClassPrivate]
    guard let result = SecKeyCreateWithData(key.x963Representation as CFData,
                                            attributes as CFDictionary, nil) else { return nil }
    return .passRetained(result)
}
