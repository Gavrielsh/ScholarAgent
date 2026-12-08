#!/bin/sh
# ScholarAgent Redis boot: write an ACL file from env, then exec the official
# image entrypoint (drops to the redis user, then redis-server).
#
# No `set -x`. Passwords stay in the environment; the ACL file stores SHA-256
# hashes (`#<hex>`), never plaintext. Do not echo REDIS_*_PASSWORD.
#
# Final command lists (empirically confirmed against BullMQ 5.78 Queue.add /
# Worker + ioredis 5.11; see scripts/smoke/redis_persistence_acl.ts):
#
# sa_web (Next.js producer + wa:idempotency:* SET NX / DEL). No @keyspace,
# @scripting, or @dangerous wholesale. No blocking, no memory-summarization,
# no admin:* keys.
#   connection: +ping +echo +hello +select +quit +client|setname +client|setinfo
#   scripting:  +eval +evalsha +script|load +script|exists
#   strings:    +get +set +del +expire +pexpire +pttl +exists +incr +type
#   hash:       +hset +hget +hmget +hgetall +hincrby +hexists +hdel +hlen +hmset
#   list:       +lpush +rpush +llen +lindex +lrange
#   zset:       +zadd +zcard +zrange +zscore +zrem +zrevrangebyscore
#               (+zrevrangebyscore: delayed Queue.add Lua; recorded NOPERM)
#   set:        +smembers
#               (+smembers: Queue.add/remove Lua; recorded NOPERM)
#   stream:     +xadd +xtrim
#   then:       -@dangerous +info
#
# sa_chat_worker (chat + memory consume, document enqueue for the sweeper,
# admin:* GET/SET/DEL/EXPIRE, and the exact key sa:worker:lease:chat).
# sa_doc_worker (document-ingestion consume and the exact key
# sa:worker:lease:doc). Same command list; the key patterns are the split.
# Redis cannot grant Queue.add without also granting BZPOPMIN on a pattern,
# so sa_chat_worker could consume document jobs. The chat process does not
# start that worker.
#   list extra: +lpop +rpop +lrem +lset +ltrim +lpos +rpoplpush
#   set:        +sadd +srem +scard +sismember +smembers
#   zset extra: +zcount +zrangebyscore +zremrangebyrank +zremrangebyscore
#               +zrevrange +zrevrangebyscore +zpopmin
#   +rename     (moveToFinished / removeOnComplete)
#   then:       -@dangerous +info +bzpopmin
#   +bzpopmin is @dangerous so it is re-added after the category strip.
#
# Denied for the app users (asserted by test:redis): KEYS, SCRIPT FLUSH,
# CLIENT KILL, CONFIG, FLUSHALL, DEBUG. There is no sa_worker user.
#
# default is password-protected (same hash as sa_admin), not `off`. Redis
# replays AOF as the default user; `default off` drops BullMQ MULTI/EXEC with
# NOPERM during load (jobs vanish across restart). The app never authenticates
# as default.

set -eu

: "${REDIS_ADMIN_PASSWORD:?REDIS_ADMIN_PASSWORD is unset or empty}"
: "${REDIS_WEB_PASSWORD:?REDIS_WEB_PASSWORD is unset or empty}"
: "${REDIS_CHAT_WORKER_PASSWORD:?REDIS_CHAT_WORKER_PASSWORD is unset or empty}"
: "${REDIS_DOC_WORKER_PASSWORD:?REDIS_DOC_WORKER_PASSWORD is unset or empty}"

# Newlines would split the ACL file into extra directives. `printf '%s'`
# emits no trailing newline, so wc -l is 0 unless the value itself has one.
reject_newline() {
  if [ "$(printf '%s' "$2" | wc -l)" -gt 0 ]; then
    echo "redis-entrypoint: $1 contains a newline" >&2
    exit 1
  fi
}
reject_newline REDIS_ADMIN_PASSWORD "$REDIS_ADMIN_PASSWORD"
reject_newline REDIS_WEB_PASSWORD "$REDIS_WEB_PASSWORD"
reject_newline REDIS_CHAT_WORKER_PASSWORD "$REDIS_CHAT_WORKER_PASSWORD"
reject_newline REDIS_DOC_WORKER_PASSWORD "$REDIS_DOC_WORKER_PASSWORD"

hash_pw() {
  printf '%s' "$1" | sha256sum | cut -d ' ' -f 1
}

# tmpfs: not persisted on the data volume. chmod 600, redis-owned so the
# dropped-privilege redis-server can read it and no other user can.
ACL_FILE=/dev/shm/users.acl
umask 077

admin_hash=$(hash_pw "$REDIS_ADMIN_PASSWORD")
web_hash=$(hash_pw "$REDIS_WEB_PASSWORD")
chat_hash=$(hash_pw "$REDIS_CHAT_WORKER_PASSWORD")
doc_hash=$(hash_pw "$REDIS_DOC_WORKER_PASSWORD")

# Producer commands (Queue.add + SET NX/DEL). Consume-side list/zset/set
# commands live only on the two worker users. Kept as one line so ACL LIST
# is reviewable.
WEB_CMDS='+ping +echo +hello +select +quit +client|setname +client|setinfo +eval +evalsha +script|load +script|exists +get +set +del +expire +pexpire +pttl +exists +incr +type +hset +hget +hmget +hgetall +hincrby +hexists +hdel +hlen +hmset +lpush +rpush +llen +lindex +lrange +smembers +zadd +zcard +zrange +zscore +zrem +zrevrangebyscore +xadd +xtrim -@dangerous +info'

# Full Lua surface for a Worker (moveToActive / moveToFinished / stalled /
# removeOnComplete) plus commands -@dangerous stripped.
WORKER_CMDS='+ping +echo +hello +select +quit +client|setname +client|setinfo +eval +evalsha +script|load +script|exists +get +set +del +expire +pexpire +pttl +exists +incr +type +rename +hset +hget +hmget +hgetall +hincrby +hexists +hdel +hlen +hmset +lpush +rpush +lpop +rpop +llen +lindex +lrange +lrem +lset +ltrim +lpos +rpoplpush +sadd +srem +scard +sismember +smembers +zadd +zcard +zcount +zrange +zrangebyscore +zrem +zremrangebyrank +zremrangebyscore +zrevrange +zrevrangebyscore +zscore +zpopmin +xadd +xtrim -@dangerous +info +bzpopmin'

{
  printf '%s\n' "user default on #${admin_hash} ~* &* +@all"
  printf '%s\n' "user sa_admin on #${admin_hash} ~* &* +@all"
  printf '%s\n' "user sa_web on #${web_hash} sanitize-payload ~wa:idempotency:* ~bull:whatsapp-incoming:* ~bull:document-ingestion:* resetchannels -@all ${WEB_CMDS}"
  printf '%s\n' "user sa_chat_worker on #${chat_hash} sanitize-payload ~bull:whatsapp-incoming:* ~bull:memory-summarization:* ~bull:document-ingestion:* ~admin:l0session:* ~admin:analytics:* ~sa:worker:lease:chat resetchannels -@all ${WORKER_CMDS}"
  printf '%s\n' "user sa_doc_worker on #${doc_hash} sanitize-payload ~bull:document-ingestion:* ~sa:worker:lease:doc resetchannels -@all ${WORKER_CMDS}"
} > "$ACL_FILE"

chown redis:redis "$ACL_FILE"
chmod 600 "$ACL_FILE"

exec /usr/local/bin/docker-entrypoint.sh redis-server /usr/local/etc/redis/redis.conf --aclfile "$ACL_FILE"
