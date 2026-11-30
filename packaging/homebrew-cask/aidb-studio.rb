cask "aidb-studio" do
  version "0.0.12"
  sha256 "897802a15cee845518aed736a4c26da31364c05abbc7a8962b7fbdac1cc4fc8d"

  url "https://github.com/keiskeies/ai-db/releases/download/v0.0.12/AiDB-Studio-0.0.12-arm64.dmg",
      verified: "github.com/keiskeies/ai-db/releases/download/"
  name "AiDB Studio"
  desc "AI-native database studio with an autonomous agent"
  homepage "https://github.com/keiskeies/ai-db"

  auto_updates true

  app "AiDB Studio.app"
end
