#!/usr/bin/env bash
# ==============================================================================
# DMZ Egress Firewall per al contenidor públic PHP (weather34 - 172.21.0.10)
# Impedeix qualsevol moviment lateral cap al host, Tailscale, homelab-net o LAN,
# mantenint operativa la sortida a Internet públic (DNS, Open-Meteo, Meteocat,
# Pla Alfa, AQI) i les respostes HTTP cap a Caddy i la xarxa local.
# ==============================================================================
set -euo pipefail

WEATHER34_IP="${WEATHER34_DMZ_IP:-172.21.0.10}"

# Assegurar que la cadena DOCKER-USER existeix (creada per Docker)
if ! iptables -L DOCKER-USER -n >/dev/null 2>&1; then
  iptables -N DOCKER-USER
fi

# ------------------------------------------------------------------------------
# 1. Cadena WEB_DMZ_INPUT: bloqueja connexions noves de weather34 cap al HOST
#    (SSH :22, Home Assistant :8123, Vaultwarden :8443/:8080, WebTerminal :7681,
#     FileBrowser :8085, Uptime Kuma :3001, GoAccess :7880/:7890,
#     Router Bridge :8081-8083, Cumulus :8998, etc.)
# ------------------------------------------------------------------------------
iptables -N WEB_DMZ_INPUT 2>/dev/null || true
iptables -F WEB_DMZ_INPUT
iptables -A WEB_DMZ_INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A WEB_DMZ_INPUT -j DROP

if ! iptables -C INPUT -s "${WEATHER34_IP}/32" -j WEB_DMZ_INPUT 2>/dev/null; then
  iptables -I INPUT 1 -s "${WEATHER34_IP}/32" -j WEB_DMZ_INPUT
fi

# ------------------------------------------------------------------------------
# 2. Cadena WEB_DMZ_FWD: bloqueja connexions noves de weather34 cap a xarxes
#    privades (LAN 192.168.0.0/16, Tailscale 100.64.0.0/10, Docker 172.16.0.0/12,
#    10.0.0.0/8, link-local 169.254.0.0/16). Permet Internet públic i respostes.
# ------------------------------------------------------------------------------
iptables -N WEB_DMZ_FWD 2>/dev/null || true
iptables -F WEB_DMZ_FWD
iptables -A WEB_DMZ_FWD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A WEB_DMZ_FWD -d 192.168.0.0/16 -j DROP
iptables -A WEB_DMZ_FWD -d 100.64.0.0/10 -j DROP
iptables -A WEB_DMZ_FWD -d 172.16.0.0/12 -j DROP
iptables -A WEB_DMZ_FWD -d 10.0.0.0/8 -j DROP
iptables -A WEB_DMZ_FWD -d 169.254.0.0/16 -j DROP
iptables -A WEB_DMZ_FWD -j RETURN

if ! iptables -C DOCKER-USER -s "${WEATHER34_IP}/32" -j WEB_DMZ_FWD 2>/dev/null; then
  iptables -I DOCKER-USER 1 -s "${WEATHER34_IP}/32" -j WEB_DMZ_FWD
fi

echo "✅ DMZ firewall aplicat correctament per a weather34 (${WEATHER34_IP})."
