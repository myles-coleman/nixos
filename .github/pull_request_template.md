## Summary

<!-- What changes, and why. Link the issue or the vault spec. -->

## Testing

<!-- Commands run and their result, e.g. `nix flake check --no-build`, `rebuild --dry-run`,
     `CGO_ENABLED=0 go test ./...` in pkgs/redteam-broker. -->

## Risk

<!-- Blast radius: which hosts change, whether a deploy is auto or manual, how to roll
     back, and anything that needs a console step. -->

## Checklist

- [ ] `alejandra .` and `nix flake check --no-build` pass
- [ ] Docs updated (`README.md`, `modules/aspects/README.md`, the affected RUNBOOK)
- [ ] No generated file or `actions.lock` edited by hand
