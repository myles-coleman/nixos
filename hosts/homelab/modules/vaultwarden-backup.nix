{
  config,
  pkgs,
  ...
}: let
  # The admin age key (also a recipient of every sops file in .sops.yaml) is the
  # recovery identity for these backups: losing homelab must not lock us out.
  # Only the public recipient belongs here; the private key stays off this host.
  backupAgeRecipient = "age1vtxkrd54h3wzlclsg9ru260alytruyr54zsv65s9rultmyywjqyspalgwx";
  backupScript = ../../../scripts/vaultwarden-backup.sh;
  gatusPushScript = ../../../scripts/gatus-push.sh;
  watchdogScript = ../../../scripts/vaultwarden-backup-watchdog.sh;
  gatusPushUrl = "https://status.cowlab.org/api/v1/endpoints/system_vaultwarden-backup/external";
in {
  # Vaultwarden's data directory lives on the host at
  # /home/bee/vaultwarden/data (see ./containers.nix). Backups are age-encrypted
  # before upload, so even a compromised S3 credential only exposes ciphertext.
  # Replace the placeholders in secrets/hosts/homelab.yaml with the s3-backups
  # unit outputs after that change applies; the script refuses placeholders.
  sops.secrets.vaultwarden_backup_s3_access_key_id = {
    sopsFile = ../../../secrets/hosts/homelab.yaml;
    owner = "root";
    group = "root";
    mode = "0400";
  };
  sops.secrets.vaultwarden_backup_s3_secret_access_key = {
    sopsFile = ../../../secrets/hosts/homelab.yaml;
    owner = "root";
    group = "root";
    mode = "0400";
  };
  # Bearer token for the Gatus Vaultwarden backup external endpoint. The same
  # value lives in the Vaultwarden secure note "Gatus Vaultwarden backup push
  # token" (UUID 6dcb1772-0cb1-4b99-a6fe-959cee1cd3fd), synced into the cluster
  # by ESO for the Gatus side.
  sops.secrets.vaultwarden_backup_gatus_token = {
    sopsFile = ../../../secrets/hosts/homelab.yaml;
    owner = "root";
    group = "root";
    mode = "0400";
  };

  environment.systemPackages = with pkgs; [
    age
    sqlite
    awscli2
  ];

  systemd.services.vaultwarden-backup = {
    description = "Encrypted Vaultwarden backup to S3";
    wants = ["network-online.target" "sops-install-secrets.service"];
    after = ["network-online.target" "sops-install-secrets.service"];
    onFailure = ["vaultwarden-backup-failure.service"];
    path = [
      pkgs.age
      pkgs.sqlite
      pkgs.awscli2
      pkgs.gnutar
      pkgs.findutils
      pkgs.gnugrep
      pkgs.coreutils
      pkgs.curl
      pkgs.bash
    ];
    environment = {
      DATA_DIR = "/home/bee/vaultwarden/data";
      OUT_DIR = "/var/lib/vaultwarden-backups";
      AGE_RECIPIENT = backupAgeRecipient;
      S3_URI = "s3://myles-homelab-backups/vaultwarden/";
      AWS_REGION = "us-west-1";
      LOCAL_RETENTION_DAYS = "14";
      AWS_ACCESS_KEY_ID_FILE = config.sops.secrets.vaultwarden_backup_s3_access_key_id.path;
      AWS_SECRET_ACCESS_KEY_FILE = config.sops.secrets.vaultwarden_backup_s3_secret_access_key.path;
      MANIFEST_OUT = "/var/lib/vaultwarden-backups/last-manifest.txt";
      GATUS_PUSH_SCRIPT = "${gatusPushScript}";
      GATUS_PUSH_URL = gatusPushUrl;
      GATUS_PUSH_TOKEN_FILE = config.sops.secrets.vaultwarden_backup_gatus_token.path;
    };
    serviceConfig = {
      Type = "oneshot";
      StateDirectory = "vaultwarden-backups";
      StateDirectoryMode = "0700";
      UMask = "0077";
      ExecStart = "${pkgs.bash}/bin/bash ${backupScript}";
    };
  };

  systemd.timers.vaultwarden-backup = {
    description = "Daily encrypted Vaultwarden backup";
    wantedBy = ["timers.target"];
    timerConfig = {
      OnCalendar = "*-*-* 03:15:00";
      Persistent = true;
      RandomizedDelaySec = "10m";
      Unit = "vaultwarden-backup.service";
    };
  };

  # Push an immediate failure to the same Gatus endpoint when the backup unit
  # fails, so a real failure alerts now instead of waiting for the 26h stale or
  # heartbeat thresholds. Runs only via OnFailure=.
  systemd.services.vaultwarden-backup-failure = {
    description = "Push Vaultwarden backup failure to Gatus";
    wants = ["network-online.target" "sops-install-secrets.service"];
    after = ["network-online.target" "sops-install-secrets.service"];
    path = [pkgs.curl pkgs.bash pkgs.coreutils];
    environment = {
      GATUS_PUSH_TOKEN_FILE = config.sops.secrets.vaultwarden_backup_gatus_token.path;
    };
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${pkgs.bash}/bin/bash ${gatusPushScript} --url ${gatusPushUrl} --token-file ${config.sops.secrets.vaultwarden_backup_gatus_token.path} --failure vaultwarden-backup-service-failed";
    };
  };

  # Hourly stale-manifest watchdog: catches a skipped or hung backup without
  # waiting for Gatus's 26h heartbeat tick. A fresh manifest does nothing.
  systemd.services.vaultwarden-backup-watchdog = {
    description = "Alert when no fresh Vaultwarden backup exists in 26 hours";
    wants = ["network-online.target" "sops-install-secrets.service"];
    after = ["network-online.target" "sops-install-secrets.service"];
    path = [pkgs.curl pkgs.bash pkgs.coreutils];
    environment = {
      MANIFEST_FILE = "/var/lib/vaultwarden-backups/last-manifest.txt";
      MAX_AGE_SECONDS = "93600";
      GATUS_PUSH_SCRIPT = "${gatusPushScript}";
      GATUS_PUSH_URL = gatusPushUrl;
      GATUS_PUSH_TOKEN_FILE = config.sops.secrets.vaultwarden_backup_gatus_token.path;
    };
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${pkgs.bash}/bin/bash ${watchdogScript}";
    };
  };

  systemd.timers.vaultwarden-backup-watchdog = {
    description = "Hourly Vaultwarden backup freshness check";
    wantedBy = ["timers.target"];
    timerConfig = {
      OnCalendar = "hourly";
      Persistent = true;
      RandomizedDelaySec = "2m";
      Unit = "vaultwarden-backup-watchdog.service";
    };
  };
}
