#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

ROOT="$(pwd)"
PKG_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ ! -f "$ROOT/package.json" ] || [ ! -d "$ROOT/server" ] || [ ! -d "$ROOT/public" ]; then
  echo "ERRO: execute este instalador na raiz do projeto Orbe (onde fica package.json)."
  exit 1
fi

ARQUIVOS=(
  "server/index.js"
  "public/index.html"
  "public/js/app.js"
  "public/css/style.css"
)

for arquivo in "${ARQUIVOS[@]}"; do
  if [ ! -f "$PKG_DIR/arquivos/$arquivo" ]; then
    echo "ERRO: arquivo do pacote ausente: arquivos/$arquivo"
    exit 1
  fi
done

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_BASE="${HOME:-/sdcard}/orbe-backups"
BACKUP="$BACKUP_BASE/comunidade-oficial-$STAMP"
mkdir -p "$BACKUP/server" "$BACKUP/public/js" "$BACKUP/public/css"

for arquivo in "${ARQUIVOS[@]}"; do
  destino="$ROOT/$arquivo"
  if [ -f "$destino" ]; then
    mkdir -p "$BACKUP/$(dirname "$arquivo")"
    cp -p "$destino" "$BACKUP/$arquivo"
  fi
done

for arquivo in "${ARQUIVOS[@]}"; do
  mkdir -p "$ROOT/$(dirname "$arquivo")"
  cp -f "$PKG_DIR/arquivos/$arquivo" "$ROOT/$arquivo"
done

node --check "$ROOT/server/index.js"
node --check "$ROOT/public/js/app.js"

echo ""
echo "Atualização da Comunidade Oficial aplicada."
echo "Backup dos arquivos anteriores: $BACKUP"
echo "O banco Neon e os dados dos usuários não foram apagados."
echo ""
echo "Próximo passo: revise git diff e faça o push para o Render quando estiver pronto."
