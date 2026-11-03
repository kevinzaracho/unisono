//! Cliente STUN mínimo: pregunta a un servidor público con qué IP:puerto nos
//! ve internet. Esa dirección ("server reflexive") es la que permite armar
//! la conexión P2P cuando el navegador está detrás de otro router.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

const MAGIC: u32 = 0x2112_A442;
const BINDING_REQUEST: u16 = 0x0001;
const BINDING_SUCCESS: u16 = 0x0101;
const XOR_MAPPED_ADDRESS: u16 = 0x0020;
const MAPPED_ADDRESS: u16 = 0x0001;

pub fn binding_request(transaction: [u8; 12]) -> [u8; 20] {
    let mut out = [0u8; 20];
    out[0..2].copy_from_slice(&BINDING_REQUEST.to_be_bytes());
    out[4..8].copy_from_slice(&MAGIC.to_be_bytes());
    out[8..20].copy_from_slice(&transaction);
    out
}

/// Si `buf` es la respuesta exitosa a un binding request, devuelve el id de
/// la transacción y la dirección mapeada.
pub fn parse_binding_response(buf: &[u8]) -> Option<([u8; 12], SocketAddr)> {
    if buf.len() < 20 {
        return None;
    }
    let kind = u16::from_be_bytes([buf[0], buf[1]]);
    let len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    if kind != BINDING_SUCCESS || buf[4..8] != MAGIC.to_be_bytes() || buf.len() < 20 + len {
        return None;
    }
    let transaction: [u8; 12] = buf[8..20].try_into().ok()?;
    let mut i = 20;
    let mut mapped = None;
    while i + 4 <= 20 + len {
        let attr = u16::from_be_bytes([buf[i], buf[i + 1]]);
        let alen = u16::from_be_bytes([buf[i + 2], buf[i + 3]]) as usize;
        let value = buf.get(i + 4..i + 4 + alen)?;
        match attr {
            XOR_MAPPED_ADDRESS => return Some((transaction, parse_address(value, true, &transaction)?)),
            MAPPED_ADDRESS => mapped = parse_address(value, false, &transaction),
            _ => {}
        }
        i += 4 + alen.div_ceil(4) * 4;
    }
    mapped.map(|a| (transaction, a))
}

fn parse_address(v: &[u8], xor: bool, transaction: &[u8; 12]) -> Option<SocketAddr> {
    if v.len() < 8 {
        return None;
    }
    let family = v[1];
    let mut port = u16::from_be_bytes([v[2], v[3]]);
    if xor {
        port ^= (MAGIC >> 16) as u16;
    }
    let ip = match family {
        0x01 => {
            let mut b: [u8; 4] = v[4..8].try_into().ok()?;
            if xor {
                for (x, m) in b.iter_mut().zip(MAGIC.to_be_bytes()) {
                    *x ^= m;
                }
            }
            IpAddr::V4(Ipv4Addr::from(b))
        }
        0x02 if v.len() >= 20 => {
            let mut b: [u8; 16] = v[4..20].try_into().ok()?;
            if xor {
                let mut key = [0u8; 16];
                key[..4].copy_from_slice(&MAGIC.to_be_bytes());
                key[4..].copy_from_slice(transaction);
                for (x, k) in b.iter_mut().zip(key) {
                    *x ^= k;
                }
            }
            IpAddr::V6(Ipv6Addr::from(b))
        }
        _ => return None,
    };
    Some(SocketAddr::new(ip, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_xor_mapped_address() {
        let tx = [7u8; 12];
        let mut resp = vec![];
        resp.extend_from_slice(&BINDING_SUCCESS.to_be_bytes());
        resp.extend_from_slice(&12u16.to_be_bytes());
        resp.extend_from_slice(&MAGIC.to_be_bytes());
        resp.extend_from_slice(&tx);
        resp.extend_from_slice(&XOR_MAPPED_ADDRESS.to_be_bytes());
        resp.extend_from_slice(&8u16.to_be_bytes());
        resp.push(0);
        resp.push(1);
        resp.extend_from_slice(&(4750u16 ^ 0x2112).to_be_bytes());
        let ip = [203u8, 0, 113, 7];
        for (b, m) in ip.iter().zip(MAGIC.to_be_bytes()) {
            resp.push(b ^ m);
        }
        let (t, addr) = parse_binding_response(&resp).unwrap();
        assert_eq!(t, tx);
        assert_eq!(addr, "203.0.113.7:4750".parse().unwrap());
    }
}
