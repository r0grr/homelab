#!/usr/bin/env bash
# ==============================================================================
# INFORME DIARI UNIFICAT D'ACTUALITZACIONS I MANTENIMENT
# Combina el resultat de Watchtower (contenidors escanejats, actualitzats,
# pendents i errors) amb l'estat de Docker, paquets Debian (APT),
# actualitzacions de seguretat (CVE) i necessitat de reinici del sistema.
# Envia un únic missatge al topic d'Actualitzacions de Telegram.
# ==============================================================================

set -uo pipefail

# Protecció de concurrència (evitar execucions solapades)
exec 200<"$0"
if ! flock -n 200; then
  echo "L'informe de manteniment ja s'està executant en un altre procés. Sortint."
  exit 0
fi

BASE_DIR="/opt/servidor"
ENV_FILE="${BASE_DIR}/.env"

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
CHAT_ID="${TELEGRAM_UPDATES_CHAT_ID:-${TELEGRAM_CHAT_ID:-}}"
TOPIC_ID="${TELEGRAM_UPDATES_TOPIC_ID:-97}"

DRY_RUN=false
TEST_REMINDER_2034=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --test-reminder-2034) TEST_REMINDER_2034=true ;;
  esac
done

if [ "$DRY_RUN" = false ] && { [ -z "$BOT_TOKEN" ] || [ -z "$CHAT_ID" ]; }; then
  echo "Error: TELEGRAM_BOT_TOKEN o CHAT_ID no configurats." >&2
  exit 1
fi

html_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s' "$s"
}

# 1. Format de la data en català
dies=("Diumenge" "Dilluns" "Dimarts" "Dimecres" "Dijous" "Divendres" "Dissabte")
mesos=("" "gener" "febrer" "març" "abril" "maig" "juny" "juliol" "agost" "setembre" "octubre" "novembre" "desembre")
dia_setmana=${dies[$(date +%w)]}
dia_mes=$(date +%-d)
mes_num=$(date +%-m)
mes_nom=${mesos[$mes_num]}
any=$(date +%Y)
hora=$(date +%H:%M)
DATA_STR="${dia_setmana}, ${dia_mes} de ${mes_nom} de ${any} - ${hora}"

# 2. Recollida de l'informe de Watchtower
echo "Consultant informe de Watchtower..."
WT_JSON=$(docker logs --since 2h watchtower 2>&1 | grep '^WT_REPORT_JSON:' | tail -n 1 | sed 's/^WT_REPORT_JSON://' || true)

if ! jq -e . >/dev/null 2>&1 <<< "$WT_JSON"; then
  echo "No hi ha informe recent als logs de Watchtower; executant comprovació monitor-only..."
  WT_JSON=$(docker exec \
    -e WATCHTOWER_NOTIFICATION_URL="logger://" \
    -e WATCHTOWER_NOTIFICATIONS="shoutrrr" \
    -e WATCHTOWER_NOTIFICATION_REPORT="true" \
    -e WATCHTOWER_NOTIFICATION_LOG_STDOUT="true" \
    watchtower /watchtower --run-once --monitor-only 2>&1 | grep '^WT_REPORT_JSON:' | tail -n 1 | sed 's/^WT_REPORT_JSON://' || true)
fi

WATCHTOWER_SECTION=""
if jq -e . >/dev/null 2>&1 <<< "$WT_JSON"; then
  WT_SCANNED=$(jq -r '.scanned // 0' <<< "$WT_JSON")
  WT_NUM_UPDATED=$(jq -r '(.updated // []) | length' <<< "$WT_JSON")
  WT_NUM_STALE=$(jq -r '(.stale // []) | length' <<< "$WT_JSON")
  WT_NUM_FAILED=$(jq -r '(.failed // []) | length' <<< "$WT_JSON")

  WATCHTOWER_SECTION="📊 <b>Watchtower:</b> ${WT_SCANNED} escanejats | ${WT_NUM_UPDATED} actualitzats | ${WT_NUM_STALE} pendents"

  if [ "$WT_NUM_UPDATED" -gt 0 ]; then
    WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n\n✅ <b>Actualitzats:</b>"
    while IFS=$'\t' read -r name cur lat; do
      [ -z "$name" ] && continue
      WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n• <code>$(html_escape "$name")</code> (<code>$(html_escape "$cur")</code> ➔ <code>$(html_escape "$lat")</code>)"
    done < <(jq -r '.updated[] | [(.name | ltrimstr("/")), .cur, .lat] | @tsv' <<< "$WT_JSON")
  fi

  if [ "$WT_NUM_STALE" -gt 0 ]; then
    WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n\n🛡️ <b>Pendents (crítics - monitor-only):</b>"
    while IFS=$'\t' read -r name cur lat; do
      [ -z "$name" ] && continue
      WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n• <code>$(html_escape "$name")</code> (<code>$(html_escape "$cur")</code> ➔ <code>$(html_escape "$lat")</code>)"
    done < <(jq -r '.stale[] | [(.name | ltrimstr("/")), .cur, .lat] | @tsv' <<< "$WT_JSON")
  fi

  if [ "$WT_NUM_FAILED" -gt 0 ]; then
    WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n\n⚠️ <b>Errors:</b>"
    while IFS=$'\t' read -r name msg; do
      [ -z "$name" ] && continue
      WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n• <code>$(html_escape "$name")</code>: $(html_escape "$msg")"
    done < <(jq -r '.failed[] | [(.name | ltrimstr("/")), .msg] | @tsv' <<< "$WT_JSON")
  fi

  if [ "$WT_NUM_UPDATED" -eq 0 ] && [ "$WT_NUM_STALE" -eq 0 ] && [ "$WT_NUM_FAILED" -eq 0 ]; then
    WATCHTOWER_SECTION="${WATCHTOWER_SECTION}\n✅ <i>Tots els contenidors monitorats al dia</i>"
  fi
else
  WATCHTOWER_SECTION="⚠️ <i>No s'ha pogut obtenir l'informe de Watchtower</i>"
fi

# 3. Estat de Contenidors Docker actius (sense comprovació redundant d'imatges)
echo "Comprovant estat de contenidors Docker..."
TOTAL_RUNNING=$(docker ps -q 2>/dev/null | wc -l)
TOTAL_ALL=$(docker ps -a -q 2>/dev/null | wc -l)
UNHEALTHY=$(docker ps --filter "health=unhealthy" -q 2>/dev/null | wc -l)
STOPPED=$((TOTAL_ALL - TOTAL_RUNNING))

HEALTH_PARTS=()
if [ "$UNHEALTHY" -gt 0 ]; then
  HEALTH_PARTS+=("⚠️ ${UNHEALTHY} amb problemes")
fi
if [ "$STOPPED" -gt 0 ]; then
  HEALTH_PARTS+=("⚠️ ${STOPPED} aturats")
fi

if [ ${#HEALTH_PARTS[@]} -eq 0 ]; then
  HEALTH_STR="Tots sans"
else
  HEALTH_STR=$(IFS=', '; echo "${HEALTH_PARTS[*]}")
fi

# 4. Comprovació d'APT, Seguretat (CVE) i Reinici (Debian)
echo "Actualitzant llistes de paquets APT..."
if command -v sudo >/dev/null 2>&1 && [ "$(id -u)" -ne 0 ]; then
  sudo apt-get update -qq >/dev/null 2>&1 || true
else
  apt-get update -qq >/dev/null 2>&1 || true
fi

UPGRADE_SIM=$(apt-get -s dist-upgrade 2>/dev/null || true)
NUM_TOTAL=$(grep -c "^Inst " <<< "$UPGRADE_SIM" || true)

# Filtrar actualitzacions procedents de repositoris de seguretat (CVEs)
SEC_LINES=$(grep "^Inst " <<< "$UPGRADE_SIM" | grep -iE "security|deb[0-9]+u" || true)
SEC_PKGS=()
if [ -n "$SEC_LINES" ]; then
  while read -r line; do
    [ -z "$line" ] && continue
    pkg=$(awk '{print $2}' <<< "$line")
    SEC_PKGS+=("$pkg")
  done < <(echo "$SEC_LINES" | sort -u)
fi
NUM_SEC=${#SEC_PKGS[@]}

# Reinici requerit?
if [ -f /var/run/reboot-required ]; then
  REBOOT_STR="⚠️ Sí"
else
  REBOOT_STR="No"
fi

# Llista formatada de paquets de seguretat
SEC_PKGS_STR=""
if [ "$NUM_SEC" -gt 0 ]; then
  for pkg in "${SEC_PKGS[@]}"; do
    SEC_PKGS_STR="${SEC_PKGS_STR}  • <code>$(html_escape "$pkg")</code>\n"
  done
fi

# 5. Construcció del missatge HTML unificat per a Telegram
MESSAGE="📦 <b>ACTUALITZACIONS I MANTENIMENT</b>
📅 <i>${DATA_STR}</i>
━━━━━━━━━━━━━━
${WATCHTOWER_SECTION}

🐳 <b>Estat de Docker:</b>
• Contenidors actius: <b>${TOTAL_RUNNING} / ${TOTAL_ALL}</b> (${HEALTH_STR})

🐧 <b>Paquets Debian (APT):</b>
• Actualitzacions pendents: <b>${NUM_TOTAL}</b>
• 🚨 Actualitzacions de Seguretat (CVE): <b>${NUM_SEC}</b>
${SEC_PKGS_STR}• ⚠️ Cal reiniciar el sistema: <b>${REBOOT_STR}</b>
━━━━━━━━━━━━━━"

RENDERED_MESSAGE=$(echo -e "$MESSAGE")

if [ "$DRY_RUN" = true ]; then
  echo "=== DRY RUN (MISSATGE RENDERITZAT) ==="
  printf '%s\n' "$RENDERED_MESSAGE"
  exit 0
fi

# 6. Enviament a Telegram
echo "Enviant informe a Telegram (Topic: ${TOPIC_ID})..."
PAYLOAD=$(jq -n \
  --arg chat_id "$CHAT_ID" \
  --arg message_thread_id "$TOPIC_ID" \
  --arg text "$RENDERED_MESSAGE" \
  '{
    chat_id: $chat_id,
    message_thread_id: ($message_thread_id | tonumber),
    text: $text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  }')

TG_RESP=$(curl -s --max-time 20 -X POST "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD" || true)

if ! jq -e '.ok == true' >/dev/null 2>&1 <<< "$TG_RESP"; then
  echo "Error enviant informe a Telegram: ${TG_RESP}" >&2
  exit 1
fi

echo "Informe enviat correctament!"

# 7. Recordatori especial a llarg termini (Desembre 2034)
# Convingut a la conversa del 29/09/2026 per a la revisió del mòdul d'estacions (pws_countdown.php)
CURRENT_YEAR=$(date +%Y)
CURRENT_MONTH=$(date +%-m)
FLAG_2034="${BASE_DIR}/scripts/.recordatori_2034_enviat"

if ([ "$CURRENT_YEAR" -ge 2034 ] && [ "$CURRENT_MONTH" -ge 12 ] && [ ! -f "$FLAG_2034" ]) || [ "$TEST_REMINDER_2034" = true ]; then
  MSG_2034="🔔 <b>RECORDATORI HOMELAB (Conversa del 29/09/2026)</b>
📅 <i>Desembre de 2034</i>

Hem arribat al <b>desembre de 2034</b>!
Tal com vam acordar a la conversa del 29 de setembre de 2026, et recordo que cal revisar les efemèrides astronòmiques de MeteoSallent (<code>cuhws/pws_countdown.php</code>) per si vols afegir o ajustar manualment la taula oficial per al cicle 2035 en endavant."

  if [ "$TEST_REMINDER_2034" = true ]; then
    MSG_2034="🧪 <b>[PROVA DE CONFIGURACIÓ]</b>\n${MSG_2034}\n\n<i>(Aquest és un enviament de prova per verificar que l'alerta del desembre de 2034 funcionarà correctament).</i>"
  fi

  PAYLOAD_2034=$(jq -n \
    --arg chat_id "$CHAT_ID" \
    --arg message_thread_id "$TOPIC_ID" \
    --arg text "$(echo -e "$MSG_2034")" \
    '{
      chat_id: $chat_id,
      message_thread_id: ($message_thread_id | tonumber),
      text: $text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    }')

  curl -s --max-time 20 -X POST "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD_2034" >/dev/null

  if [ "$TEST_REMINDER_2034" = false ]; then
    touch "$FLAG_2034"
  fi
  echo "Recordatori de Desembre 2034 processat correctament!"
fi
