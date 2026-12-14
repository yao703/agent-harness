#!/bin/bash
env | sort | grep -Ei "proxy|cert|ssl|ca_|tls" | sed -E "s/(KEY|TOKEN|SECRET|PASS)[A-Z_]*=.*/\1=***/I" >&2
exit 1
