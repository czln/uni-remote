#pragma once

#ifndef UR_DIRECT_TLS_TEST
#error "Ephemeral identities are for isolated TLS tests only"
#endif

#ifdef X509_NAME
#undef X509_NAME
#endif
#ifdef X509_EXTENSIONS
#undef X509_EXTENSIONS
#endif
#ifdef X509_CERT_PAIR
#undef X509_CERT_PAIR
#endif

#include <openssl/bn.h>
#include <openssl/ec.h>
#include <openssl/evp.h>
#include <openssl/nid.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <openssl/x509.h>

#include <array>
#include <cstdint>
#include <vector>

namespace ur::win::test {

struct TestIdentity {
    std::vector<uint8_t> certDer;
    std::array<uint8_t, 97> rawKey{};
    std::array<uint8_t, 32> pin{};
};

inline bool generateSelfSignedP256(const char *cn, TestIdentity &out) {
    EC_KEY *ec = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
    if (!ec || EC_KEY_generate_key(ec) != 1) {
        if (ec) EC_KEY_free(ec);
        return false;
    }

    const EC_GROUP *grp = EC_KEY_get0_group(ec);
    const EC_POINT *pub = EC_KEY_get0_public_key(ec);
    const BIGNUM *priv = EC_KEY_get0_private_key(ec);
    if (!grp || !pub || !priv) {
        EC_KEY_free(ec);
        return false;
    }

    const size_t octLen = EC_POINT_point2oct(
        grp, pub, POINT_CONVERSION_UNCOMPRESSED, out.rawKey.data(), 65, nullptr);
    if (octLen != 65 || out.rawKey[0] != 0x04) {
        EC_KEY_free(ec);
        return false;
    }
    if (BN_bn2bin_padded(out.rawKey.data() + 65, 32, priv) != 1) {
        EC_KEY_free(ec);
        return false;
    }

    EVP_PKEY *pkey = EVP_PKEY_new();
    if (!pkey || EVP_PKEY_assign_EC_KEY(pkey, ec) != 1) {
        if (!pkey) EC_KEY_free(ec);
        else EVP_PKEY_free(pkey);
        return false;
    }

    X509 *x = X509_new();
    if (!x) {
        EVP_PKEY_free(pkey);
        return false;
    }

    X509_set_version(x, 2);
    ASN1_INTEGER_set(X509_get_serialNumber(x), 1);
    X509_gmtime_adj(X509_get_notBefore(x), -60);
    X509_gmtime_adj(X509_get_notAfter(x), 86400);
    X509_set_pubkey(x, pkey);

    X509_NAME *name = X509_get_subject_name(x);
    X509_NAME_add_entry_by_txt(
        name, "CN", MBSTRING_ASC,
        reinterpret_cast<const unsigned char *>(cn), -1, -1, 0);
    X509_set_issuer_name(x, name);

    if (X509_sign(x, pkey, EVP_sha256()) <= 0) {
        X509_free(x);
        EVP_PKEY_free(pkey);
        return false;
    }

    const int derLen = i2d_X509(x, nullptr);
    if (derLen <= 0) {
        X509_free(x);
        EVP_PKEY_free(pkey);
        return false;
    }
    out.certDer.resize(static_cast<size_t>(derLen));
    uint8_t *p = out.certDer.data();
    i2d_X509(x, &p);

    SHA256(out.certDer.data(), out.certDer.size(), out.pin.data());

    X509_free(x);
    EVP_PKEY_free(pkey);
    return true;
}

} // namespace ur::win::test
