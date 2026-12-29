#!/bin/bash
# Local CI script for OCaml crypto verifier
# Run this from the ocaml-crypto-verifier directory

set -e

echo "🚀 Starting local OCaml CI..."

# Check if opam is available
if ! command -v opam &> /dev/null; then
    echo "❌ opam not found. Please install opam first."
    exit 1
fi

# Check if we're in the right directory
if [ ! -f "crypto_verifier.opam" ]; then
    echo "❌ crypto_verifier.opam not found. Run this script from ocaml-crypto-verifier directory."
    exit 1
fi

echo "📦 Installing dependencies..."
opam install . --deps-only --yes --with-test

echo "🏗️  Building project..."
opam exec -- dune build

echo "🧪 Running tests..."
opam exec -- dune test

echo "🐳 Building Docker image..."
docker build -t crypto-verifier-test .

echo "🧪 Testing Docker container..."
container=$(docker run -d -p 127.0.0.1:8001:8001 crypto-verifier-test)
trap 'docker rm -f "$container" >/dev/null' EXIT
sleep 5

PORT=8001 bash test.sh

echo "🎉 Local OCaml CI completed successfully!"
