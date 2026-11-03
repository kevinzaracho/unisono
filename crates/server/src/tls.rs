//! Certificados para servir la página por HTTPS en la red local.
//!
//! El navegador solo deja usar AudioWorklet y el micrófono en un "contexto
//! seguro", y una IP de la red local por HTTP no lo es. Se crea una
//! autoridad certificante propia (una sola vez, se guarda) y con ella un
//! certificado para las IPs y el nombre `.local` de esta compu. Si en la otra
//! compu se instala la CA (`/unisono-ca.crt`), la página abre sin avisos; si
//! no, alcanza con aceptar el aviso una vez.

use anyhow::Context;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose, SanType,
};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use time::{Duration, OffsetDateTime};

pub struct Certs {
    pub cert_pem: String,
    pub key_pem: String,
    pub ca_pem: String,
}

pub fn data_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    home.join("Library/Application Support/Unisono")
}

pub fn load_or_create(dir: &Path, names: &[String], ips: &[IpAddr]) -> anyhow::Result<Certs> {
    std::fs::create_dir_all(dir).with_context(|| format!("creando {}", dir.display()))?;
    let ca_key_path = dir.join("ca-key.pem");
    let ca_path = dir.join("ca.pem");
    let (ca_key_pem, ca_pem) = match (
        std::fs::read_to_string(&ca_key_path),
        std::fs::read_to_string(&ca_path),
    ) {
        (Ok(k), Ok(c)) => (k, c),
        _ => {
            let key = KeyPair::generate()?;
            let mut params = CertificateParams::new(Vec::<String>::new())?;
            params
                .distinguished_name
                .push(DnType::CommonName, "Unisono CA local");
            params
                .distinguished_name
                .push(DnType::OrganizationName, "Unisono");
            params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
            params.key_usages = vec![
                KeyUsagePurpose::KeyCertSign,
                KeyUsagePurpose::CrlSign,
                KeyUsagePurpose::DigitalSignature,
            ];
            let now = OffsetDateTime::now_utc();
            params.not_before = now - Duration::days(1);
            params.not_after = now + Duration::days(3650);
            let cert = params.self_signed(&key)?;
            let (k, c) = (key.serialize_pem(), cert.pem());
            std::fs::write(&ca_key_path, &k)?;
            std::fs::write(&ca_path, &c)?;
            (k, c)
        }
    };

    // El certificado del servidor se rehace si cambiaron las IPs o está por vencer.
    let mut sans: Vec<String> = names.to_vec();
    sans.extend(ips.iter().map(|ip| ip.to_string()));
    sans.sort();
    sans.dedup();
    let wanted = sans.join(",");
    let leaf_path = dir.join("servidor.pem");
    let leaf_key_path = dir.join("servidor-key.pem");
    let meta_path = dir.join("servidor.txt");
    if let (Ok(cert), Ok(key), Ok(meta)) = (
        std::fs::read_to_string(&leaf_path),
        std::fs::read_to_string(&leaf_key_path),
        std::fs::read_to_string(&meta_path),
    ) {
        let mut lines = meta.lines();
        let same = lines.next() == Some(wanted.as_str());
        let fresh = lines
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .is_some_and(|until| until - OffsetDateTime::now_utc().unix_timestamp() > 30 * 86400);
        if same && fresh {
            return Ok(Certs {
                cert_pem: cert,
                key_pem: key,
                ca_pem,
            });
        }
    }

    let ca_key = KeyPair::from_pem(&ca_key_pem)?;
    let issuer = Issuer::from_ca_cert_pem(&ca_pem, ca_key)?;
    let key = KeyPair::generate()?;
    let mut params = CertificateParams::new(Vec::<String>::new())?;
    params.subject_alt_names = names
        .iter()
        .filter_map(|n| n.clone().try_into().ok().map(SanType::DnsName))
        .chain(ips.iter().map(|ip| SanType::IpAddress(*ip)))
        .collect();
    params
        .distinguished_name
        .push(DnType::CommonName, names.first().cloned().unwrap_or_else(|| "unisono".into()));
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature, KeyUsagePurpose::KeyEncipherment];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.use_authority_key_identifier_extension = true;
    let now = OffsetDateTime::now_utc();
    // macOS no acepta certificados de servidor de más de 825 días; Chrome, de más de 398.
    let until = now + Duration::days(390);
    params.not_before = now - Duration::days(1);
    params.not_after = until;
    let cert = params.signed_by(&key, &issuer)?;
    let (cert_pem, key_pem) = (cert.pem(), key.serialize_pem());
    std::fs::write(&leaf_path, &cert_pem)?;
    std::fs::write(&leaf_key_path, &key_pem)?;
    std::fs::write(&meta_path, format!("{wanted}\n{}\n", until.unix_timestamp()))?;
    Ok(Certs {
        cert_pem,
        key_pem,
        ca_pem,
    })
}
