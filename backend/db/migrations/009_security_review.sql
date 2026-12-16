-- Findings from the pre-launch security review.

-- 1. A tenant connection sees only the people in its own hotel, never every user on the platform.
DROP POLICY app_read ON users;
CREATE POLICY app_read ON users FOR SELECT TO hotel_app USING (
  EXISTS (SELECT 1 FROM hotel_memberships m
           WHERE m.user_id = users.id AND m.hotel_id = nullif(current_setting('app.hotel_id', true), '')::uuid));

-- 2. Functions: PUBLIC (which includes Supabase's anon/authenticated API roles) keeps no EXECUTE right.
--    The app's own roles get it back explicitly (citext comparisons need it).
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hotel_app, hotel_platform;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hotel_app, hotel_platform;
