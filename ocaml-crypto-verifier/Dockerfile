# Multi-stage build for OCaml crypto verifier
FROM ocaml/opam:debian-13-ocaml-5.5 AS builder

# Install system dependencies
RUN sudo apt-get update && sudo apt-get install -y \
    pkg-config \
    libssl-dev \
    libgmp-dev \
    && sudo rm -rf /var/lib/apt/lists/*

# Copy source code (expecting build context to be the ocaml-crypto-verifier directory)
RUN mkdir -p /home/opam/ocaml-crypto-verifier
WORKDIR /home/opam/ocaml-crypto-verifier

# Copy only dependency files first for better caching
COPY --chown=opam:opam dune-project crypto_verifier.opam ./
RUN opam update && opam install . --deps-only --yes

# Now copy source code
COPY --chown=opam:opam . ./

# Build the application (only this layer rebuilds when code changes)
RUN opam exec -- dune build @install

# Runtime stage
FROM debian:13-slim

# Install runtime dependencies
RUN apt-get update && apt-get install -y \
    libssl3t64 \
    libgmp10 \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Create app user
RUN useradd --create-home --shell /bin/bash app
USER app

# Copy built binary
WORKDIR /home/app
COPY --from=builder /home/opam/ocaml-crypto-verifier/_build/install/default/bin/crypto_verifier_server ./crypto-verifier

# Expose port
EXPOSE 8001

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD curl -f http://localhost:8001/health || exit 1

# Run the server
CMD ["./crypto-verifier"]
