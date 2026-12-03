#!/bin/sh
# Creates a self-signed certificate for local macOS signing tests.
# Squirrel.Mac requires a compatible signature: reuse the same certificate
# for both test builds and keep the key and password offline.
set -eu
out=${1:?"usage: scripts/create-mac-sign-cert.sh <new-directory> | --workspace"}
name="NeoRead Self-Signed"
workspace=false
if [ "$out" = "--workspace" ]; then
  workspace=true
  out="$HOME/Library/Application Support/NeoRead Workspace Signing"
  account=$(/usr/bin/id -un)
  name="NeoRead Workspace Local - $account"
  service=io.github.zjj-low-key.neoread-workspace.signing
fi
if [ -e "$out" ]; then
  echo "$out already exists; refusing to overwrite a signing certificate." >&2
  exit 1
fi
openssl=/usr/bin/openssl
[ -x "$openssl" ] || openssl=openssl
umask 077
mkdir "$out"
cleanup() {
  rm -f "$out/key.pem" "$out/cert.cnf" "$out/cert.pem" "$out/neoread-sign.p12" "$out/neoread-sign.p12.base64" "$out/password.txt"
  rmdir "$out"
}
trap cleanup EXIT
cat >"$out/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = "$name"
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
EOF
password=$("$openssl" rand -hex 32)
NEOREAD_CERT_PASSWORD="$password" "$openssl" req -x509 -newkey rsa:3072 -sha256 -days 7300 \
  -config "$out/cert.cnf" -passout env:NEOREAD_CERT_PASSWORD -keyout "$out/key.pem" -out "$out/cert.pem"
NEOREAD_CERT_PASSWORD="$password" "$openssl" pkcs12 -export -name "$name" -passin env:NEOREAD_CERT_PASSWORD \
  -inkey "$out/key.pem" -in "$out/cert.pem" -out "$out/neoread-sign.p12" \
  -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
  -passout env:NEOREAD_CERT_PASSWORD
rm "$out/key.pem" "$out/cert.cnf"
if [ "$workspace" = true ]; then
  # No -U: never replace an existing password or rotate an earlier identity.
  # Send the secret over stdin rather than placing it in a process argument.
  printf 'add-generic-password -a "%s" -s "%s" -w "%s"\n' "$account" "$service" "$password" | /usr/bin/security -i >/dev/null 2>&1
  stored=$(/usr/bin/security find-generic-password -a "$account" -s "$service" -w)
  [ "$stored" = "$password" ] || { echo "Could not store the matching signing password in Keychain." >&2; exit 1; }
  trap - EXIT
  "$openssl" x509 -in "$out/cert.pem" -noout -subject -fingerprint -sha256
  exit 0
fi
base64 <"$out/neoread-sign.p12" | tr -d '\n' >"$out/neoread-sign.p12.base64"
printf '%s' "$password" >"$out/password.txt"
trap - EXIT
"$openssl" x509 -in "$out/cert.pem" -noout -fingerprint -sha1
cat <<EOF

Created $out. Back up neoread-sign.p12 and password.txt offline.
For local packaging, pass the base64 file contents and password via
NEOREAD_MAC_SIGN_P12 and NEOREAD_MAC_SIGN_P12_PASSWORD.
EOF
