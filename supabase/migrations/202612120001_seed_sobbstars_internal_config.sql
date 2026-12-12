-- SOBBSTARS internal configuration seed. Keep public membership display disabled until full acceptance.
insert into public.sk_admin_settings (setting_key, setting_value, updated_at)
values (
  'sobbstars_membership',
  '{
    "enabled": false,
    "rules": {"deduct_refunds": true, "exclude_wallet_topups": true, "lifetime_level": false},
    "birthday": {"enabled": true, "delivery": "wallet_credit", "once_per_year": true, "collection": "month_day"},
    "tiers": [
      {"level": 1, "code": "Aqua", "name": "水漾", "threshold": 0, "benefit": "", "upgrade_reward": 0, "birthday_wallet_credit": 10},
      {"level": 2, "code": "Bubble", "name": "泡沫", "threshold": 6000, "benefit": "升級禮 NT$20 優惠券", "upgrade_reward": 20, "birthday_wallet_credit": 15},
      {"level": 3, "code": "Crystal", "name": "冰晶", "threshold": 12000, "benefit": "升級禮 NT$50 優惠券", "upgrade_reward": 50, "birthday_wallet_credit": 25},
      {"level": 4, "code": "Starlight", "name": "星耀", "threshold": 36000, "benefit": "升級禮 NT$100 優惠券", "upgrade_reward": 100, "birthday_wallet_credit": 50}
    ],
    "badges": [
      {"id": "first_order", "title": "初遇星光", "english": "FIRST SPARK", "metric": "orders", "threshold": 1},
      {"id": "little_treasure", "title": "閃耀珍藏", "english": "LITTLE TREASURE", "metric": "spend", "threshold": 3000},
      {"id": "crystal_keeper", "title": "水晶收藏", "english": "CRYSTAL KEEPER", "metric": "spend", "threshold": 8000},
      {"id": "star_guardian", "title": "星辰守護者", "english": "STAR GUARDIAN", "metric": "spend", "threshold": 15000},
      {"id": "sweet_memory", "title": "美好紀念", "english": "SWEET MEMORY", "metric": "orders", "threshold": 5},
      {"id": "shining_bond", "title": "閃耀羈絆", "english": "SHINING BOND", "metric": "orders", "threshold": 10},
      {"id": "legend_collector", "title": "傳說收藏家", "english": "LEGEND COLLECTOR", "metric": "orders", "threshold": 20}
    ]
  }'::jsonb,
  now()
)
on conflict (setting_key) do nothing;
