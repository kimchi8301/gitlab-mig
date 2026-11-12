#!/bin/bash
# systemd 없이 omnibus runit 감독 프로세스를 직접 띄운 뒤 reconfigure
set -e
mkdir -p /etc/gitlab
if [ ! -f /etc/gitlab/gitlab.rb.applied ]; then
  echo "$GITLAB_OMNIBUS_CONFIG" >> /etc/gitlab/gitlab.rb
  touch /etc/gitlab/gitlab.rb.applied
fi
/opt/gitlab/embedded/bin/runsvdir-start &
sleep 3
gitlab-ctl reconfigure
gitlab-ctl tail &
wait
