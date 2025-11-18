#!/bin/bash
set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${YELLOW}SwiftPM Proxy Integration Test Runner${NC}"
echo "========================================"
echo ""

# Check prerequisites
echo "Checking prerequisites..."

if ! command -v swift &> /dev/null; then
    echo -e "${RED}✗ Swift is not installed${NC}"
    exit 1
fi
echo -e "${GREEN}✓${NC} Swift: $(swift --version | head -1)"

if ! command -v node &> /dev/null; then
    echo -e "${RED}✗ Node.js is not installed${NC}"
    exit 1
fi
echo -e "${GREEN}✓${NC} Node.js: $(node --version)"

if ! command -v aws &> /dev/null; then
    echo -e "${RED}✗ AWS CLI is not installed${NC}"
    exit 1
fi
echo -e "${GREEN}✓${NC} AWS CLI: $(aws --version | cut -d' ' -f1)"

# Check AWS credentials
if ! aws sts get-caller-identity &> /dev/null; then
    echo -e "${RED}✗ AWS credentials not configured${NC}"
    exit 1
fi
echo -e "${GREEN}✓${NC} AWS Credentials configured"

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
    echo ""
    echo "Installing dependencies..."
    npm install
fi

# Run the test
echo ""
echo "Running integration test..."
echo ""

npm test

echo ""
echo -e "${GREEN}Integration test completed successfully!${NC}"
