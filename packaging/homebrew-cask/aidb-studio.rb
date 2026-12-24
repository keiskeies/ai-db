cask "aidb-studio" do
  version "0.0.13"
  sha256 "f321016d28eb9d5cd9619959d40c03468022d2da17af8dc28a7ffd6ade18b599"

  url "https://github.com/keiskeies/ai-db/releases/download/v0.0.13/AiDB-Studio-0.0.13-arm64.dmg",
      verified: "github.com/keiskeies/ai-db/releases/download/"
  name "AiDB Studio"
  desc "AI-native database studio with an autonomous agent"
  homepage "https://github.com/keiskeies/ai-db"

  auto_updates true

  app "AiDB Studio.app"
end
