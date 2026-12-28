-- Frozen release baseline. Keep independent of the live migration history.
CREATE TABLE settings (
		id INTEGER PRIMARY KEY CHECK(id = 1),
		revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
		source TEXT NOT NULL,
		cleanup TEXT
	) STRICT;
CREATE TABLE sessions (
		id TEXT PRIMARY KEY,
		key TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL UNIQUE,
		revision TEXT NOT NULL CHECK(length(revision) = 36),
		config TEXT NOT NULL,
		template TEXT,
		template_version TEXT,
		profile_probe INTEGER CHECK(profile_probe = 1),
		tabs TEXT,
		last_used_at TEXT,
		created_at TEXT NOT NULL
	) STRICT;
CREATE TABLE session_runtime (
		key TEXT PRIMARY KEY,
		session_id TEXT UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
		reservation TEXT,
		instance_id TEXT UNIQUE,
		daemon_pid INTEGER CHECK(daemon_pid > 0),
		socket_path TEXT,
		auth_token TEXT CHECK(length(auth_token)=64),
		status TEXT NOT NULL CHECK(status IN ('reserved','starting','running')),
		started_at TEXT,
		CHECK(status!='reserved' OR reservation IS NOT NULL),
		CHECK((status='reserved') = (instance_id IS NULL)),
		CHECK((status='reserved') = (daemon_pid IS NULL)),
		CHECK((status='reserved') = (socket_path IS NULL)),
		CHECK((status='reserved') = (auth_token IS NULL)),
		CHECK((status='reserved') = (started_at IS NULL)),
		CHECK(status!='running' OR session_id IS NOT NULL)
	) STRICT;
CREATE TABLE templates (
		key TEXT PRIMARY KEY,
		name TEXT NOT NULL UNIQUE,
		version TEXT UNIQUE,
		url TEXT,
		state TEXT CHECK(state IN ('unchecked','ready')),
		saved_at TEXT,
		login_session TEXT UNIQUE,
		login_url TEXT,
		CHECK(version IS NOT NULL OR login_session IS NOT NULL),
		CHECK((login_session IS NULL) = (login_url IS NULL)),
		CHECK((version IS NULL) = (saved_at IS NULL) AND (version IS NULL) = (state IS NULL))
	) STRICT;
PRAGMA user_version=1;
