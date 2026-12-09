# NEXO 1.3 — исходный проект

Новая отдельная сборка NEXO на React + Vite + Supabase. Она рассчитана на существующую схему NEXO:
`nexo_profiles`, `nexo_conversations`, `nexo_members`, `nexo_messages`, `nexo_devices`,
`nexo_push_subscriptions`.

## Что включено

- регистрация и вход через Supabase Auth;
- личные диалоги через RPC `nexo_start_direct`;
- поиск пользователей по имени и `@username`;
- создание групповых чатов и добавление участников;
- редактирование имени, никнейма и информации о себе;
- загрузка аватара в Supabase Storage;
- клиентское E2EE с отдельными envelope для устройств участников;
- realtime-обновление сообщений;
- PWA-манифест и service worker;
- подключение Web Push (для iPhone — установленное веб-приложение на экран «Домой», iOS 16.4+).

## Важно перед публикацией

1. Сделайте резервную копию Supabase.
2. Установите зависимости: `npm install`.
3. Скопируйте `.env.example` в `.env` и заполните URL и publishable/anon key вашего Supabase-проекта.
4. Выполните SQL из `supabase/migrations/202612090001_nexo_profiles_avatars.sql` в SQL Editor Supabase.
   Миграция добавляет индекс для уникальности никнеймов без учёта регистра и bucket аватаров.
   Она не удаляет и не пересоздаёт переписки.
5. Запустите `npm run dev`, проверьте регистрацию, личный чат, группу и отправку E2EE-сообщений.
6. Для production выполните `npm run build`; папка публикации — `dist`.
7. Для Cloudflare Pages: подключите Git-репозиторий либо загрузите содержимое `dist`; build command `npm run build`, output directory `dist`.
8. В настройках Pages добавьте переменные `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_VAPID_PUBLIC_KEY`.

## Push-уведомления

Клиентская часть регистрирует `/sw.js` и сохраняет подписку в `nexo_push_subscriptions`.
Для реальной доставки должен быть настроен серверный Supabase Edge Function `nexo-push` и VAPID public/private key pair.
Приватный VAPID-ключ нельзя помещать в этот ZIP или в переменные `VITE_*`.
На iPhone Web Push работает только в поддерживаемом iOS, когда сайт добавлен на экран «Домой» и открыт как веб-приложение.

## Ограничения этой сборки

- ZIP содержит исходный проект, а не уже собранный `dist`.
- Сборка требует `npm install` в среде с доступом к npm registry.
- Перед production необходимо проверить действующие RLS-политики и Edge Function push на вашем Supabase-проекте.
- Новые участники группы должны хотя бы один раз войти в NEXO, чтобы зарегистрировать устройство E2EE. Отправка остановится, если у участника нет зарегистрированного ключа.
- Это клиентская реализация E2EE, а не независимый аудит криптографического протокола.
