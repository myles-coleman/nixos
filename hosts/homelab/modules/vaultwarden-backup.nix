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

  environment.systemPackages = with pkgs; [
    age
    sqlite
    awscli2
  ];

  systemd.services.vaultwarden-backup = {
    description = "Encrypted Vaultwarden backup to S3";
    wants = ["network-online.target" "sops-install-secrets.service"];
    after = ["network-online.target" "sops-install-secrets.service"];
    path = [
      pkgs.age
      pkgs.sqlite
      pkgs.awscli2
      pkgs.gnutar
      pkgs.findutils
      pkgs.gnugrep
      pkgs.coreutils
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
}
