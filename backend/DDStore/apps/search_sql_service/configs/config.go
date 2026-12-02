package configs

import (
	"os"
	"strconv"

	"github.com/joho/godotenv"
)

type Config struct {
	AppName    string
	Port       string
	ConnectStr string
	MaxConns   int32
}

var Cfg Config

func LoadConfig() {
	// .env is optional: in containers config comes from real environment vars.
	godotenv.Load("./configs/.env")

	// 20 connections, about what Elasticsearch's search thread pool gives search_service on this
	// kind of machine, so neither side of the comparison is limited by its pool first.
	maxConns, err := strconv.Atoi(getEnv("DB_MAX_CONNS", "20"))
	if err != nil {
		maxConns = 20
	}

	Cfg = Config{
		AppName:    getEnv("APP_NAME", "PC Store Search SQL"),
		Port:       getEnv("PORT", "8890"),
		ConnectStr: getEnv("DB_CONN_STR", "postgres://ddstore:ddstore@localhost:5432/ddstore_search?sslmode=disable"),
		MaxConns:   int32(maxConns),
	}
}

func getEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
